
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { ObjectId } = require("mongodb");
const { randomUUID } = require("crypto");

const { connectDB, client } = require("./mongo");

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static("public"));

let db;
// AUTHENTICATION
async function protect(req, res, next) {
    try {
        const header = req.headers.authorization;

        if (!header || !header.startsWith("Bearer ")) {
            return res.status(401).json({
                error: "Please login first"
            });
        }

        const token = header.split(" ")[1];

        const decoded = jwt.verify(
            token,
            process.env.JWT_SECRET
        );

        if (!ObjectId.isValid(decoded.userId)) {
            return res.status(401).json({
                error: "Invalid user"
            });
        }

        req.userId = decoded.userId;
        next();

    } catch (error) {
        return res.status(401).json({
            error: "Authentication failed"
        });
    }
}


// GET WALLET
app.get("/api/wallet", protect, async (req, res) => {
    try {
        const userId = req.userId;

        const defaultBalances = {
            NGN: 0,
            USD: 0,
            SAR: 0,
            CNY: 0,
            GBP: 0,
            EUR: 0,
            XOF: 0,
            XAF: 0
        };

        await db.collection("wallets").updateOne(
            { userId },
            {
                $setOnInsert: {
                    userId,
                    balanceNGN: 0,
                    currency: "NGN",
                    createdAt: new Date()
                }
            },
            { upsert: true }
        );

        await db.collection("wallets").updateOne(
            { userId, balances: { $exists: false } },
            { $set: { balances: defaultBalances } }
        );
        const walletId = "CAK" + require("crypto").randomBytes(5).toString("hex").toUpperCase();

        await db.collection("wallets").updateOne(
            { userId, walletId: { $exists: false } },
            { $set: { walletId } }
        );
        const wallet = await db.collection("wallets")
            .findOne({ userId });

        res.json({ message: "Wallet loaded", wallet });

    } catch (error) {
        console.error("Wallet error:", error);

        res.status(500).json({
            error: "Could not load wallet"
        });
    }
});

// LOOK UP RECIPIENT
app.get("/api/recipient/:walletId", protect, async (req, res) => {
    try {
        const walletId = String(req.params.walletId || "")
            .trim()
            .toUpperCase();

        if (!/^CAK[A-F0-9]{10}$/.test(walletId)) {
            return res.status(400).json({
                error: "Invalid CaptainAK Wallet ID"
            });
        }

        const recipientWallet = await db.collection("wallets")
            .findOne({ walletId });

        if (!recipientWallet) {
            return res.status(404).json({
                error: "Recipient wallet not found"
            });
        }

        if (recipientWallet.userId === req.userId) {
            return res.status(400).json({
                error: "You cannot transfer to your own wallet"
            });
        }

        const recipient = await db.collection("users")
            .findOne({
                _id: new ObjectId(recipientWallet.userId)
            });

        if (!recipient) {
            return res.status(404).json({
                error: "Recipient account not found"
            });
        }

        res.json({
            walletId: recipientWallet.walletId,
            name: recipient.name
        });

    } catch (error) {
        console.error("Recipient lookup error:", error);

        res.status(500).json({
            error: "Could not find recipient"
        });
    }
});

// TEST MODE DEPOSIT
app.post("/api/test/deposit", protect, async (req, res) => {
    if (process.env.WALLET_TEST_MODE !== "true") {
        return res.status(403).json({
            error: "Test deposits are disabled"
        });
    }

    const { amount, currency } = req.body;

    const allowedCurrencies = [
        "NGN", "USD", "SAR", "CNY",
        "GBP", "EUR", "XOF", "XAF"
    ];

    const value = Number(amount);

    if (
        !allowedCurrencies.includes(currency) ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 1000000 ||
        Math.round(value * 100) !== value * 100
    ) {
        return res.status(400).json({
            error: "Invalid amount or currency"
        });
    }

    const session = client.startSession();

    const reference = randomUUID();

    try {
        await session.withTransaction(async () => {
            const wallets = db.collection("wallets");

            const defaults = {
                NGN: 0, USD: 0, SAR: 0, CNY: 0,
                GBP: 0, EUR: 0, XOF: 0, XAF: 0
            };

            await wallets.updateOne(
                { userId: req.userId },
                {
                    $setOnInsert: {
                        userId: req.userId,
                        balanceNGN: 0,
                        balances: defaults,
                        createdAt: new Date()
                    }
                },
                { upsert: true, session }
            );

            const balanceUpdate = {
                [`balances.${currency}`]: value
            };

            if (currency === "NGN") {
                balanceUpdate.balanceNGN = value;
            }

            await wallets.updateOne(
                { userId: req.userId },
                { $inc: balanceUpdate },
                { session }
            );

            await db.collection("transactions").insertOne(
                {
                    userId: req.userId,
                    reference,
                    type: "TEST_DEPOSIT",
                    amount: value,
                    currency,
                    status: "TEST_ONLY",
                    description: "Simulated test deposit",
                    createdAt: new Date()
                },
                { session }
            );
        });

        res.status(201).json({
            message: "Test deposit successful",
            reference,
            amount: value,
            currency,
            status: "TEST_ONLY"
        });

    } catch (error) {
        console.error("Test deposit error:", error);

        res.status(500).json({
            error: "Test deposit failed"
        });

    } finally {
        await session.endSession();
    }
});


 // TEST MODE WALLET TRANSFER
app.post("/api/transfer", protect, async (req, res) => {

    if (process.env.WALLET_TEST_MODE !== "true") {
        return res.status(403).json({
            error: "Wallet transfers are disabled"
        });
    }

    const {
        recipientWalletId,
        amount,
        currency,
        description,
        idempotencyKey
    } = req.body;

    const walletId = String(recipientWalletId || "")
        .trim()
        .toUpperCase();

    const allowedCurrencies = [
        "NGN", "USD", "SAR", "CNY",
        "GBP", "EUR", "XOF", "XAF"
    ];

    const value = Number(amount);

    if (
        !/^CAK[A-F0-9]{10}$/.test(walletId) ||
        !allowedCurrencies.includes(currency) ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 1000000 ||
        Math.round(value * 100) !== value * 100 ||
        typeof idempotencyKey !== "string" ||
        !/^[A-Za-z0-9-]{16,100}$/.test(idempotencyKey) ||
        (description && String(description).length > 120)
    ) {
        return res.status(400).json({
            error: "Invalid transfer details"
        });
    }

    const session = client.startSession();
    const reference = "CAK-TRF-" + randomUUID();
    const createdAt = new Date();

    try {
        let result;

        await session.withTransaction(async () => {

            const wallets = db.collection("wallets");
            const records = db.collection("transactions");

            const previous = await records.findOne({
                userId: req.userId,
                idempotencyKey
            }, { session });

            if (previous) {
                result = {
                    reference: previous.reference,
                    amount: previous.amount,
                    currency: previous.currency,
                    status: previous.status,
                    createdAt: previous.createdAt,
                    description: previous.description,
                    recipient: {
                        walletId: previous.counterpartyWalletId,
                        name: previous.counterpartyName
                    }
                };
                return;
            }

            const senderWallet = await wallets.findOne({
                userId: req.userId
            }, { session });

            if (!senderWallet) {
                throw new Error("Sender wallet not found");
            }

            const recipientWallet = await wallets.findOne({
                walletId
            }, { session });

            if (!recipientWallet) {
                throw new Error("Recipient wallet not found");
            }

            if (recipientWallet.userId === req.userId) {
                throw new Error("You cannot transfer to your own wallet");
            }

            const recipientUser = await db.collection("users").findOne({
                _id: new ObjectId(recipientWallet.userId)
            }, { session });

            if (!recipientUser) {
                throw new Error("Recipient account not found");
            }

            const senderBalance = Number(
                currency === "NGN"
                    ? senderWallet.balanceNGN || 0
                    : senderWallet.balances?.[currency] || 0
            );

            if (senderBalance < value) {
                throw new Error("Insufficient wallet balance");
            }

            const debit = {
                [`balances.${currency}`]: -value
            };

            const credit = {
                [`balances.${currency}`]: value
            };

            if (currency === "NGN") {
                credit.balanceNGN = value;
            }

            const debitFilter = {
                userId: req.userId,
                [`balances.${currency}`]: { $gte: value }
            };

            if (currency === "NGN") {
                debit.balanceNGN = -value;
                debitFilter.balanceNGN = { $gte: value };
            }

            const debitResult = await wallets.updateOne(
                debitFilter,
                { $inc: debit },
                { session }
            );

            if (debitResult.modifiedCount !== 1) {
                throw new Error("Insufficient wallet balance");
            }

            const creditResult = await wallets.updateOne(
                { userId: recipientWallet.userId },
                { $inc: credit },
                { session }
            );

            if (creditResult.modifiedCount !== 1) {
                throw new Error("Recipient wallet could not be credited");
            }

            const transferDescription =
                String(description || "").trim() ||
                "Wallet transfer";

            await records.insertMany([
                {
                    userId: req.userId,
                    reference,
                    idempotencyKey,
                    type: "TRANSFER_SENT",
                    amount: value,
                    currency,
                    status: "TEST_ONLY",
                    description: transferDescription,
                    counterpartyName: recipientUser.name,
                    counterpartyWalletId: walletId,
                    createdAt
                },
                {
                    userId: recipientWallet.userId,
                    reference,
                    type: "TRANSFER_RECEIVED",
                    amount: value,
                    currency,
                    status: "TEST_ONLY",
                    description: transferDescription,
                    counterpartyName: senderWallet.walletId,
                    counterpartyWalletId: senderWallet.walletId,
                    createdAt
                }
            ], { session });

            result = {
                reference,
                amount: value,
                currency,
                status: "TEST_ONLY",
                description: transferDescription,
                createdAt,
                recipient: {
                    walletId,
                    name: recipientUser.name
                }
            };
        });

        res.status(200).json({
            message: "Simulated wallet transfer successful",
            transaction: result
        });

    } catch (error) {
        console.error("Transfer error:", error);

        const message = [
            "Sender wallet not found",
            "Recipient wallet not found",
            "Recipient account not found",
            "You cannot transfer to your own wallet",
            "Insufficient wallet balance",
            "Recipient wallet could not be credited"
        ];

        res.status(
            message.includes(error.message) ? 400 : 500
        ).json({
            error: message.includes(error.message)
                ? error.message
                : "Transfer failed. No funds were moved."
        });

    } finally {
        await session.endSession();
    }
});


// TRANSACTION HISTORY
app.get("/api/transactions", protect, async (req, res) => {
    try {
        const transactions = await db
            .collection("transactions")
            .find({ userId: req.userId })
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray();

        res.json({ transactions });

    } catch (error) {
        res.status(500).json({
            error: "Could not load transactions"
        });
    }
});
// HOME
app.get("/", (req, res) => {
    res.json({
        message: "Welcome to CaptainAK Wallet API",
        status: "Running"
    });
});

// HEALTH CHECK
app.get("/api/health", (req, res) => {
    res.json({
        server: "Online",
        database: db ? "Connected" : "Disconnected"
    });
});

// REGISTER
app.post("/api/register", async (req, res) => {
    try {
        const { name, email, password } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({
                error: "All fields are required"
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                error: "Password must be at least 8 characters"
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        const existingUser = await db.collection("users")
            .findOne({ email: normalizedEmail });

        if (existingUser) {
            return res.status(409).json({
                error: "Email already registered"
            });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const user = {
            name: name.trim(),
            email: normalizedEmail,
            password: hashedPassword,
            createdAt: new Date()
        };

        const result = await db.collection("users")
            .insertOne(user);

        res.status(201).json({
            message: "Registration successful",
            userId: result.insertedId
        });

    } catch (error) {
        console.error("Registration error:", error);

        res.status(500).json({
            error: "Registration failed"
        });
    }
});

// LOGIN
app.post("/api/login", async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                error: "Email and password are required"
            });
        }

        const user = await db.collection("users")
            .findOne({
                email: email.trim().toLowerCase()
            });

        if (!user) {
            return res.status(401).json({
                error: "Invalid email or password"
            });
        }

        const passwordMatch = await bcrypt.compare(
            password,
            user.password
        );

        if (!passwordMatch) {
            return res.status(401).json({
                error: "Invalid email or password"
            });
        }

        const token = jwt.sign(
            { userId: user._id.toString() },
            process.env.JWT_SECRET,
            { expiresIn: "1d" }
        );

        res.json({
            message: "Login successful",
            token,
            user: {
                id: user._id,
                name: user.name,
                email: user.email
            }
        });

    } catch (error) {
        console.error("Login error:", error);

        res.status(500).json({
            error: "Login failed"
        });
    }
});

// START SERVER
async function startServer() {
    try {
        db = await connectDB();
await db.collection("transactions").createIndex(
    {
        userId: 1,
        idempotencyKey: 1
    },
    {
        unique: true,
        partialFilterExpression: {
            idempotencyKey: { $type: "string" }
        },
        name: "unique_transfer_idempotency"
    }
);
        const PORT = process.env.PORT || 3000;

        app.listen(PORT, "0.0.0.0", () => {
            console.log(`CaptainAK API running on port ${PORT}`);
        });

    } catch (error) {
        console.error("Server startup failed:", error);
        process.exit(1);
    }
}

startServer();

