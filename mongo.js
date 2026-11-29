
require("dotenv").config();

const { MongoClient } = require("mongodb");

const client = new MongoClient(process.env.MONGO_URI);

async function connectDB() {
    await client.connect();

    console.log("MongoDB connected successfully!");

    return client.db("captainak_wallet");
}

module.exports = { connectDB, client };

