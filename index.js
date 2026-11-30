//  ------------  Requiring ------------
const express = require('express');
const cors = require('cors');
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const stripe = require("stripe")(process.env.Stripe_Secret);
const app = express();
const port = process.env.PORT || 5000;


//  ------------  Async error handling ------------
// Express 4 does not catch errors thrown in async handlers. Without this, a failed
// database call crashes the whole Vercel function (FUNCTION_INVOCATION_FAILED).
['get', 'post', 'put', 'patch', 'delete'].forEach(method => {
    const original = app[method].bind(app);
    app[method] = (path, ...handlers) => {
        if (handlers.length === 0) return original(path); // app.get('setting')
        return original(path, ...handlers.map(handler =>
            (typeof handler === 'function' && handler.length < 4)
                ? (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
                : handler
        ));
    };
});


//  ------------  middleware ------------
app.use(cors());
app.use(express.json());
const verifyJwt = (req, res, next) => {
    const headerInfo = req.headers.authorization;
    if (!headerInfo) {
        return res.status(401).send({ message: "unauthorized access" })
    }
    const token = headerInfo.split(' ')[1];
    jwt.verify(token, process.env.Jwt_Random_Bytes, function (err, decoded) {
        if (err) {
            return res.status(401).send({ message: "unauthorized access" })
        }
        req.decoded = decoded;
        next();
    })
}


//  ------------  Database ------------
// Prefer a full connection string (MONGODB_URI). The old username/password variables
// still work together with Mongodb_Cluster (e.g. cluster0.xxxxx.mongodb.net).
const uri = process.env.MONGODB_URI ||
    `mongodb+srv://${process.env.Mongodb_Username}:${process.env.Mongodb_Password}@${process.env.Mongodb_Cluster || 'cluster0.lf7jbxk.mongodb.net'}/?retryWrites=true&w=majority`;
const client = new MongoClient(uri, {
    serverApi: ServerApiVersion.v1,
    // Fail fast instead of hanging until Vercel times the request out
    serverSelectionTimeoutMS: 8000,
});
const db = client.db(process.env.DB_NAME || 'mobile_vend');

const usersCollection = db.collection("users");
const mobileCategories = db.collection('mobile_categories');
const mobileCollections = db.collection('mobile_collections');
const orderCollections = db.collection('order_collections');
const wiselistCollection = db.collection('wiselist_collections');
const paymentCollection = db.collection('payment_collections');

// Emails listed in ADMIN_EMAILS (comma separated) are treated as admins
const adminEmails = (process.env.ADMIN_EMAILS || '')
    .split(',').map(email => email.trim().toLowerCase()).filter(Boolean);

// A fresh database has no brands, and sellers can't add phones without them
const defaultCategories = [
    { name: 'Samsung', image: 'https://cdn.simpleicons.org/samsung' },
    { name: 'Apple', image: 'https://cdn.simpleicons.org/apple' },
    { name: 'Xiaomi', image: 'https://cdn.simpleicons.org/xiaomi' },
    { name: 'OnePlus', image: 'https://cdn.simpleicons.org/oneplus' },
    { name: 'Google', image: 'https://cdn.simpleicons.org/google' },
    { name: 'Huawei', image: 'https://cdn.simpleicons.org/huawei' },
    { name: 'Oppo', image: 'https://cdn.simpleicons.org/oppo' },
    { name: 'Vivo', image: 'https://cdn.simpleicons.org/vivo' },
    { name: 'Motorola', image: 'https://cdn.simpleicons.org/motorola' },
    { name: 'Nokia', image: 'https://cdn.simpleicons.org/nokia' },
];
let categoriesChecked = false;
const ensureCategories = async () => {
    if (categoriesChecked) return;
    if (await mobileCategories.estimatedDocumentCount() === 0) {
        await mobileCategories.insertMany(defaultCategories.map(category => ({ ...category })));
    }
    categoriesChecked = true;
}

const toObjectId = id => {
    if (!ObjectId.isValid(id)) {
        const error = new Error('Invalid id');
        error.status = 400;
        throw error;
    }
    return new ObjectId(id);
}

const verifyRole = async (req, res, next) => {
    const email = req?.decoded?.email;
    const user = await usersCollection.findOne({ email: email });
    if (user?.role === 'admin' || adminEmails.includes(String(email).toLowerCase())) {
        req.role = "admin";
    }
    else if (user?.role === 'seller') {
        req.role = "seller";
    }
    next();
}
const forbidden = res => res.status(403).send({ message: "forbidden access" });


app.get('/', (req, res) => res.send("The mobile vend server is now running"));

// Reports whether the database is reachable
app.get('/health', async (req, res) => {
    try {
        await db.command({ ping: 1 });
        res.send({ server: 'ok', database: 'ok' });
    }
    catch (error) {
        res.status(503).send({ server: 'ok', database: 'unreachable', error: error.message });
    }
})

app.get('/jwt', async (req, res) => {
    const email = req.query.email;
    const token = jwt.sign({ email: email }, process.env.Jwt_Random_Bytes, { expiresIn: '1d' });
    res.send({ token });
})


/*
____________________________________________________

                    Users section

____________________________________________________
*/


app.post('/users', async (req, res) => {
    const userInfo = req.body;
    const email = userInfo?.email;
    const findQuery = { email: userInfo.email, joinFrom: userInfo.joinFrom }
    const isAvailable = await usersCollection.findOne(findQuery);
    if (isAvailable) {
        return res.send({ message: 'Users Already Added', email });
    }
    const result = await usersCollection.insertOne(userInfo);
    res.send({ result, email });
})
app.get('/users', verifyJwt, verifyRole, async (req, res) => {
    const email = req.query.email, joinfrom = req.query.joinfrom;
    const id = req.query.id;
    if (req?.query?.need) {
        if (req?.role === 'admin' && req?.query?.need === 'seller') {
            const sellers = await usersCollection.find({ role: 'seller' }).toArray();
            return res.send(sellers);
        }
        if (req?.role === 'admin' && req?.query?.need === 'buyer') {
            const buyers = await usersCollection.find({ role: 'buyer' }).toArray();
            return res.send(buyers);
        }
        return forbidden(res);
    }

    if (id) {
        const user = await usersCollection.findOne({ _id: toObjectId(id) });
        return res.send(user || {});
    }
    if (email && joinfrom) {
        const user = await usersCollection.findOne({ $and: [{ email: email }, { joinFrom: joinfrom }] });
        if (user && adminEmails.includes(String(user.email).toLowerCase())) {
            user.role = 'admin';
        }
        return res.send(user || {});
    }
    if (req?.role !== 'admin') {
        return forbidden(res);
    }
    const users = await usersCollection.find({}).toArray();
    res.send(users);
})
app.delete('/users', verifyJwt, verifyRole, async (req, res) => {
    if (req?.role !== 'admin') return forbidden(res);
    const result = await usersCollection.deleteOne({ _id: toObjectId(req.query.id) });
    res.send(result);
})
app.put('/users', verifyJwt, verifyRole, async (req, res) => {
    if (req?.role !== 'admin') return forbidden(res);
    const query = { _id: toObjectId(req.query.id) };
    const updateItem = { $set: { status: 'verified' } }
    const result = await usersCollection.updateOne(query, updateItem);
    res.send(result);
})

/*
____________________________________________________

                Category section

____________________________________________________
*/


app.get('/categories', async (req, res) => {
    await ensureCategories();
    const result = await mobileCategories.find({}).toArray();
    res.send(result);
})


/*
____________________________________________________

                    All Phone section

____________________________________________________
*/


app.post('/allPhones', verifyJwt, verifyRole, async (req, res) => {
    if (req?.role !== 'seller') return forbidden(res);
    const result = await mobileCollections.insertOne(req.body);
    res.send(result);
})
app.get('/allPhones', async (req, res) => {
    const userId = req.query.id;
    const condition = req.query.condition;
    const neededItems = req.query.need;
    if (neededItems === "promoteItems") {
        const query = { promoteStatus: true, soldStatus: false }
        const result = await mobileCollections.find(query).toArray();
        return res.send(result);
    }
    if (userId) {
        const result = await mobileCollections.find({ sellerDbId: userId }).toArray();
        return res.send(result);
    }
    if (condition === 'report') {
        const result = await mobileCollections.find({ report: { $nin: ["0", null] } }).toArray();
        return res.send(result);
    }
    const result = await mobileCollections.find({}).toArray();
    res.send(result);
})
app.get('/getAllPhones', verifyJwt, verifyRole, async (req, res) => {
    if (req?.role !== 'seller') return forbidden(res);
    const buyers = await mobileCollections.find({ sellerDbId: req.query.sellerId, soldStatus: true }).toArray();
    res.send(buyers);
})
app.patch('/allPhones', async (req, res) => {
    const id = req.query.id;
    const promot = req.query.promot;
    if (promot) {
        const result = await mobileCollections.updateOne({ _id: toObjectId(promot) }, { $set: { promoteStatus: true } })
        return res.send(result);
    }
    const findOneItem = await mobileCollections.findOne({ _id: toObjectId(id) })
    const count = JSON.stringify((parseInt(findOneItem?.report) || 0) + 1);
    const result = await mobileCollections.updateOne({ _id: toObjectId(id) }, { $set: { report: count } })
    res.send(result);
})
app.delete('/allPhones', verifyJwt, verifyRole, async (req, res) => {
    const phoneId = req.query.id;
    if (!phoneId || (req?.role !== 'seller' && req?.role !== 'admin')) return forbidden(res);
    const result = await mobileCollections.deleteOne({ _id: toObjectId(phoneId) });
    res.send(result);
})

/*
____________________________________________________

        Single Phone & Single Category section

____________________________________________________
*/


app.get('/singleCategory/:id', verifyJwt, async (req, res) => {
    const result = await mobileCollections.find({ categoryId: req.params.id }).toArray();
    res.send(result);
})
app.get('/singlePhone/:id', async (req, res) => {
    const result = await mobileCollections.findOne({ _id: toObjectId(req.params.id) });
    res.send(result || {});
})

/*
____________________________________________________

                  Orders section

____________________________________________________
*/
app.post('/orders', verifyJwt, async (req, res) => {
    const orderData = req.body;
    const query = {
        userId: orderData?.userId,
        phoneId: orderData?.phoneId,
    }
    const isAvailable = await orderCollections.findOne(query);
    if (isAvailable) {
        return res.send({ message: "alreadyAdded" });
    }
    const result = await orderCollections.insertOne(orderData);
    res.send(result);
})
app.get('/orders', verifyJwt, async (req, res) => {
    const orders = await orderCollections.find({ userId: req.query.id }).toArray();
    res.send(orders);
})
app.delete('/orders', verifyJwt, async (req, res) => {
    const result = await orderCollections.deleteOne({ _id: toObjectId(req.query.id) });
    res.send(result);
})

/*
____________________________________________________

                WiseList section

____________________________________________________
*/


app.post('/wiseList', verifyJwt, async (req, res) => {
    const wiseListData = req.body;
    const query = {
        userId: wiseListData?.userId,
        phoneId: wiseListData?.phoneId,
    }
    const isAvailable = await wiselistCollection.findOne(query);
    if (isAvailable) {
        return res.send({ message: "alreadyAdded" });
    }
    const result = await wiselistCollection.insertOne(wiseListData);
    res.send(result);
})
app.get('/wiseList', verifyJwt, async (req, res) => {
    const wiseListItems = await wiselistCollection.find({ userId: req.query.id }).toArray();
    res.send(wiseListItems);
})
app.delete('/wiseList', verifyJwt, async (req, res) => {
    const result = await wiselistCollection.deleteOne({ _id: toObjectId(req.query.id) });
    res.send(result);
})



/*
____________________________________________________

              Payment section

____________________________________________________
*/

app.post('/create-payment-intent', async (req, res) => {
    const order = req.body;
    const amount = Math.round(Number(order.price) * 100);
    if (!amount || amount <= 0) {
        return res.status(400).send({ message: "Invalid price" });
    }
    const paymentIntent = await stripe.paymentIntents.create({
        amount: amount,
        currency: "bdt",
        "payment_method_types": [
            'card'
        ],
    });
    res.send({ clientSecret: paymentIntent.client_secret, });
})

app.post('/payments', verifyJwt, async (req, res) => {
    const payment = req.body;
    const transactionId = payment?.transactionId;
    const wiseList = req.query.wiseList;
    if (wiseList === 'true') {
        const newOrder = {
            userName: payment?.buyerName, userEmail: payment?.buyerEmail, userId: payment?.buyerId, price: payment?.amount, phone: payment?.phoneName,
            phoneId: payment?.phoneId, soldStatus: true, transactionId: transactionId
        }
        await wiselistCollection.deleteMany({ phoneId: payment?.phoneId });
        await orderCollections.insertOne(newOrder);
    }
    else {
        await orderCollections.updateMany({ phoneId: payment?.phoneId }, { $set: { soldStatus: true } });
        await orderCollections.updateOne(
            { userId: payment?.buyerId, phoneId: payment?.phoneId },
            { $set: { transactionId: transactionId } }
        );
    }

    await mobileCollections.updateOne({ _id: toObjectId(payment?.phoneId) }, {
        $set: {
            soldStatus: true,
            buyerId: payment?.buyerId,
            buyerName: payment?.buyerName,
            buyerEmail: payment?.buyerEmail,
        }
    });

    const result = await paymentCollection.insertOne(payment);
    res.send(result);
})


//  ------------  Errors ------------
app.use((req, res) => res.status(404).send({ message: "Route not found" }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    console.error(err);
    res.status(err.status || 500).send({ message: err.status ? err.message : "Internal server error" });
});


// Vercel imports the app; locally we start a server
if (require.main === module) {
    app.listen(port, () => console.log(`The mobile vend server is running on ${port} port.`));
}
module.exports = app;
