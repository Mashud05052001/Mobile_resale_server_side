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
app.set('trust proxy', true); // so req.protocol is https behind Vercel's proxy
app.use(cors());
app.use(express.json({ limit: '4mb' })); // room for base64 images (Vercel caps bodies at 4.5 MB)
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
const imageCollection = db.collection('images');
// Emails of accounts an admin deleted; they can't sign back in (#17)
const blockedCollection = db.collection('blocked_users');
const isBlocked = async email => Boolean(await blockedCollection.findOne({ email: String(email || '').toLowerCase() }));

// Demo mode completes payments without Stripe (no valid Stripe key, or PAYMENT_MODE=demo)
const paymentMode = (process.env.PAYMENT_MODE || (process.env.Stripe_Secret ? 'stripe' : 'demo')).toLowerCase();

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

// Case-insensitive exact email match (Firebase lowercases emails; old records may not be)
const emailQuery = email => ({ email: { $regex: `^${String(email || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
// All user-record ids belonging to the caller (one person can have a password and a Google record)
const callerIds = async req => {
    if (!req.decoded?.email) return [];
    const mine = await usersCollection.find(emailQuery(req.decoded.email), { projection: { _id: 1 } }).toArray();
    return mine.map(u => String(u._id));
};
// Middleware: attaches req.myIds after verifyJwt
const loadCaller = async (req, res, next) => {
    req.myIds = await callerIds(req);
    next();
};
// Purchased = this buyer paid (has a transaction id). Unavailable = someone else bought the phone.
// Worked out from the phone, so older orders wrongly marked "sold" are corrected too.
const withPurchaseStatus = async items => {
    const ids = [...new Set(items.map(i => i.phoneId).filter(id => ObjectId.isValid(id)))].map(id => new ObjectId(id));
    const phones = new Map((await mobileCollections.find({ _id: { $in: ids } }, { projection: { soldStatus: 1, buyerId: 1 } }).toArray())
        .map(p => [String(p._id), p]));
    return items.map(item => {
        const phone = phones.get(String(item.phoneId));
        const purchased = Boolean(item.transactionId) && String(phone?.buyerId ?? item.userId) === String(item.userId);
        return { ...item, soldStatus: purchased, unavailable: !purchased && (!phone || Boolean(phone.soldStatus)) };
    });
};
// Fields of a seller that buyers may see on a listing
const publicSeller = u => u && ({ _id: u._id, name: u.name, email: u.email, image: u.image, role: u.role, status: u.status });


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

// Issues our JWT only to someone who proves they are signed in to Firebase as that email.
// The client sends its Firebase ID token; Google's Identity Toolkit tells us whose it is.
const firebaseApiKey = process.env.FIREBASE_API_KEY;
const emailFromFirebaseToken = async idToken => {
    const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseApiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.users?.[0]?.email?.toLowerCase() || null;
}
app.get('/jwt', async (req, res) => {
    const email = req.query.email;
    if (!email) return res.status(400).send({ message: "email is required" });
    if (firebaseApiKey) {
        const idToken = (req.headers.authorization || '').split(' ')[1];
        const verifiedEmail = idToken && await emailFromFirebaseToken(idToken);
        if (!verifiedEmail || verifiedEmail !== String(email).toLowerCase()) {
            return res.status(401).send({ message: "unauthorized access" });
        }
    }
    if (await isBlocked(email)) return res.status(403).send({ message: "This account has been removed by an admin." });
    const token = jwt.sign({ email: email }, process.env.Jwt_Random_Bytes, { expiresIn: '1d' });
    res.send({ token });
})


/*
____________________________________________________

                    Image section

____________________________________________________
*/

// Stores an uploaded image (sent as a base64 data URL) and returns a public URL for it
const allowedImageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
app.post('/images', async (req, res) => {
    // Uploads come from sign-up (Firebase signed in, no JWT yet) and Add Product, so accept a Firebase ID token
    if (firebaseApiKey) {
        const idToken = (req.headers.authorization || '').split(' ')[1];
        const email = idToken && await emailFromFirebaseToken(idToken);
        if (!email) return res.status(401).send({ message: "Please sign in to upload images" });
    }
    const match = /^data:([a-z/+]+);base64,(.+)$/i.exec(req.body?.image || '');
    if (!match || !allowedImageTypes.includes(match[1].toLowerCase())) {
        return res.status(400).send({ message: "Send a JPEG, PNG, WEBP or GIF image as a base64 data URL" });
    }
    const data = Buffer.from(match[2], 'base64');
    if (data.length > 2 * 1024 * 1024) {
        return res.status(413).send({ message: "Image must be smaller than 2 MB" });
    }
    const result = await imageCollection.insertOne({ contentType: match[1].toLowerCase(), data, createdAt: new Date() });
    res.send({ success: true, url: `${req.protocol}://${req.get('host')}/images/${result.insertedId}` });
})
app.get('/images/:id', async (req, res) => {
    const image = await imageCollection.findOne({ _id: toObjectId(req.params.id) });
    if (!image) return res.status(404).send({ message: "Image not found" });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(image.data.buffer);
})


/*
____________________________________________________

                    Users section

____________________________________________________
*/


app.post('/users', async (req, res) => {
    const userInfo = { ...req.body };
    const email = userInfo?.email;
    if (!email) return res.status(400).send({ message: "email is required" });
    // The caller must be signed in to Firebase as this email
    if (firebaseApiKey) {
        const idToken = (req.headers.authorization || '').split(' ')[1];
        const verifiedEmail = idToken && await emailFromFirebaseToken(idToken);
        if (!verifiedEmail || verifiedEmail !== String(email).toLowerCase()) {
            return res.status(401).send({ message: "unauthorized access" });
        }
    }
    if (await isBlocked(email)) return res.status(403).send({ message: "This account has been removed by an admin." });
    // Only buyer or seller can be chosen; admin comes from ADMIN_EMAILS alone
    userInfo.role = userInfo.role === 'seller' ? 'seller' : 'buyer';
    delete userInfo.status; // "verified" is granted by an admin, never self-assigned
    delete userInfo._id;
    const findQuery = { email: userInfo.email, joinFrom: userInfo.joinFrom }
    const isAvailable = await usersCollection.findOne(findQuery);
    if (isAvailable) {
        return res.send({ message: 'Users Already Added', email });
    }
    // Accounts listed in ADMIN_EMAILS are stored as admins, not buyers
    if (adminEmails.includes(String(email).toLowerCase())) userInfo.role = 'admin';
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
            const buyers = await usersCollection.find({ role: 'buyer', email: { $nin: adminEmails } }).toArray();
            return res.send(buyers);
        }
        return forbidden(res);
    }

    if (id) {
        const user = await usersCollection.findOne({ _id: toObjectId(id) });
        if (!user) return res.send({});
        // Your own record, or any record for an admin
        if (req.role === 'admin' || String(user.email).toLowerCase() === String(req.decoded.email).toLowerCase()) return res.send(user);
        // Anyone logged in may see a seller's public listing details
        if (user.role === 'seller') return res.send(publicSeller(user));
        return forbidden(res);
    }
    if (email && joinfrom) {
        // Only your own record (admins may look anyone up)
        if (req.role !== 'admin' && String(email).toLowerCase() !== String(req.decoded.email).toLowerCase()) return forbidden(res);
        const user = await usersCollection.findOne({ $and: [emailQuery(email), { joinFrom: joinfrom }] });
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
    const user = await usersCollection.findOne({ _id: toObjectId(req.query.id) });
    if (!user) return res.status(404).send({ message: "User not found" });
    if (adminEmails.includes(String(user.email).toLowerCase())) return res.status(400).send({ message: "Admins can't be deleted here" });
    const id = String(user._id);
    // Unsold listings go; sold ones stay so buyers keep their purchase history
    await mobileCollections.deleteMany({ sellerDbId: id, soldStatus: { $ne: true } });
    // The person's unpaid bookings and wishlist go too
    await orderCollections.deleteMany({ userId: id, transactionId: { $exists: false } });
    await wiselistCollection.deleteMany({ userId: id });
    await blockedCollection.updateOne({ email: String(user.email).toLowerCase() }, { $set: { email: String(user.email).toLowerCase(), blockedAt: new Date() } }, { upsert: true });
    const result = await usersCollection.deleteMany(emailQuery(user.email));
    res.send({ ...result, acknowledged: true });
})
app.post('/users/become-seller', verifyJwt, loadCaller, async (req, res) => {
    if (!req.myIds.length) return res.status(404).send({ message: "Account not found" });
    const result = await usersCollection.updateMany(
        { _id: { $in: req.myIds.map(id => new ObjectId(id)) }, role: 'buyer' },
        { $set: { role: 'seller' } }
    );
    res.send({ acknowledged: true, updated: result.modifiedCount });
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


const CONDITIONS = ['Almost New', 'Used - Like New', 'Used - No Other Problems', 'Used - With Some Problems'];
const text = (v, max = 200) => (typeof v === 'string' || typeof v === 'number') ? String(v).trim().slice(0, max) : '';
app.post('/allPhones', verifyJwt, verifyRole, loadCaller, async (req, res) => {
    if (req?.role !== 'seller') return forbidden(res);
    const b = req.body || {};
    const seller = await usersCollection.findOne({ _id: { $in: req.myIds.map(id => new ObjectId(id)) }, role: 'seller' });
    if (!seller) return forbidden(res);
    const category = ObjectId.isValid(b.categoryId) ? await mobileCategories.findOne({ _id: new ObjectId(b.categoryId) }) : null;
    const phone = {
        name: text(b.name, 80),
        model: category?.name,
        categoryId: category ? String(category._id) : '',
        state: text(b.state, 40),
        area: text(b.area, 80),
        status: b.status === 'Copy' ? 'Copy' : 'Original',
        condition: b.condition,
        purchasedPrice: Number(b.purchasedPrice),
        sellingPrice: Number(b.sellingPrice),
        usingTime: Number(b.usingTime),
        sellingReason: text(b.sellingReason, 120),
        detailes: text(b.detailes, 2000),
        sellerNumber: text(b.sellerNumber, 20),
        imageURL: text(b.imageURL, 500),
    };
    const problems = [];
    if (!phone.name) problems.push('phone name');
    if (!category) problems.push('brand');
    if (!CONDITIONS.includes(phone.condition)) problems.push('condition');
    if (!(phone.purchasedPrice > 0 && phone.purchasedPrice <= 10000000)) problems.push('purchase price');
    if (!(phone.sellingPrice > 0 && phone.sellingPrice <= 10000000)) problems.push('selling price');
    if (!(Number.isInteger(phone.usingTime) && phone.usingTime >= 0 && phone.usingTime <= 240)) problems.push('months used');
    if (!phone.state || !phone.area) problems.push('location');
    if (!/^\+?[0-9]{8,15}$/.test(phone.sellerNumber)) problems.push('contact number');
    if (!/^https?:\/\//.test(phone.imageURL)) problems.push('photo');
    if (problems.length) return res.status(400).send({ message: `Please check: ${problems.join(', ')}` });
    const now = new Date();
    const result = await mobileCollections.insertOne({
        ...phone,
        // Trusted fields come from the server, never from the request
        sellerDbId: String(seller._id),
        sellerName: seller.name,
        report: 0,
        reportedBy: [],
        soldStatus: false,
        promoteStatus: false,
        createdAt: now,
        uploadDate: now.toISOString(),
    });
    res.send(result);
})
// Adds sellerVerified to each phone with one query, so cards don't each fetch the seller
const withSellerStatus = async phones => {
    const ids = [...new Set(phones.map(p => p.sellerDbId).filter(id => ObjectId.isValid(id)))].map(id => new ObjectId(id));
    const verified = new Set((await usersCollection.find({ _id: { $in: ids }, status: 'verified' }, { projection: { _id: 1 } }).toArray())
        .map(u => String(u._id)));
    return phones.map(p => ({ ...p, sellerVerified: verified.has(String(p.sellerDbId)) }));
}
// With ?page=, returns one page as { items, page, limit, total, hasMore } for infinite scroll.
// sort: new (default), lth (price low to high), htl (high to low). Prices are stored as strings.
const sendPhones = async (req, res, query) => {
    if (req.query.page === undefined) {
        const result = await mobileCollections.find(query).sort({ _id: -1 }).toArray();
        return res.send(await withSellerStatus(result));
    }
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit) || 12));
    const sortBy = { lth: { priceNum: 1, _id: -1 }, htl: { priceNum: -1, _id: -1 } }[req.query.sort] || { _id: -1 };
    const [items, total] = await Promise.all([
        mobileCollections.aggregate([
            { $match: query },
            { $addFields: { priceNum: { $convert: { input: '$sellingPrice', to: 'double', onError: 0, onNull: 0 } } } },
            { $sort: sortBy },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            { $project: { priceNum: 0 } },
        ]).toArray(),
        mobileCollections.countDocuments(query),
    ]);
    res.send({ items: await withSellerStatus(items), page, limit, total, hasMore: page * limit < total });
}
app.get('/allPhones', async (req, res) => {
    const userId = req.query.id;
    const condition = req.query.condition;
    const neededItems = req.query.need;
    let query = {};
    if (neededItems === "promoteItems") query = { promoteStatus: true, soldStatus: false };
    else if (userId) query = { sellerDbId: userId };
    // Older listings store the count as text ("1"), newer ones as a number: compare numerically
    else if (condition === 'report') query = { $expr: { $gt: [{ $convert: { input: '$report', to: 'int', onError: 0, onNull: 0 } }, 0] } };
    await sendPhones(req, res, query);
})
// Numbers for the home page
app.get('/stats', async (req, res) => {
    const [phones, sold, sellers, verifiedSellers, brands] = await Promise.all([
        mobileCollections.countDocuments({}),
        mobileCollections.countDocuments({ soldStatus: true }),
        usersCollection.countDocuments({ role: 'seller' }),
        usersCollection.countDocuments({ role: 'seller', status: 'verified' }),
        mobileCategories.countDocuments({}),
    ]);
    res.send({ phones, available: phones - sold, sold, sellers, verifiedSellers, brands });
})
app.get('/getAllPhones', verifyJwt, verifyRole, loadCaller, async (req, res) => {
    if (req?.role !== 'seller') return forbidden(res);
    if (!req.myIds.includes(String(req.query.sellerId))) return forbidden(res);
    const buyers = await mobileCollections.find({ sellerDbId: req.query.sellerId, soldStatus: true }).toArray();
    res.send(buyers);
})
app.patch('/allPhones', verifyJwt, verifyRole, loadCaller, async (req, res) => {
    const id = req.query.id;
    const promot = req.query.promot;
    if (promot) {
        // Only the seller who listed the phone may promote it
        const phone = await mobileCollections.findOne({ _id: toObjectId(promot) });
        if (req.role !== 'seller' || !phone || !req.myIds.includes(String(phone.sellerDbId))) return forbidden(res);
        if (phone.soldStatus) return res.status(400).send({ message: "Sold phones can't be promoted" });
        const result = await mobileCollections.updateOne({ _id: phone._id }, { $set: { promoteStatus: true } })
        return res.send(result);
    }
    const phone = await mobileCollections.findOne({ _id: toObjectId(id) }, { projection: { sellerDbId: 1, report: 1, reportedBy: 1 } });
    if (!phone) return res.status(404).send({ message: "Phone not found" });
    if (req.myIds.includes(String(phone.sellerDbId))) return res.status(400).send({ message: "You can't report your own listing." });
    const reporter = String(req.decoded.email).toLowerCase();
    // Count each person once: only update if they haven't reported this phone before
    const result = await mobileCollections.updateOne(
        { _id: phone._id, reportedBy: { $ne: reporter } },
        [{ $set: { reportedBy: { $concatArrays: [{ $ifNull: ['$reportedBy', []] }, [reporter]] }, report: { $add: [{ $convert: { input: '$report', to: 'int', onError: 0, onNull: 0 } }, 1] } } }]
    );
    if (result.matchedCount === 0) return res.status(409).send({ message: "You have already reported this listing." });
    res.send(result);
})
app.delete('/allPhones', verifyJwt, verifyRole, loadCaller, async (req, res) => {
    const phoneId = req.query.id;
    if (!phoneId || (req?.role !== 'seller' && req?.role !== 'admin')) return forbidden(res);
    if (req.role !== 'admin') {
        const phone = await mobileCollections.findOne({ _id: toObjectId(phoneId) }, { projection: { sellerDbId: 1 } });
        if (!phone) return res.status(404).send({ message: "Phone not found" });
        if (!req.myIds.includes(String(phone.sellerDbId))) return forbidden(res);
    }
    const result = await mobileCollections.deleteOne({ _id: toObjectId(phoneId) });
    res.send(result);
})

/*
____________________________________________________

        Single Phone & Single Category section

____________________________________________________
*/


app.get('/singleCategory/:id', async (req, res) => {
    await sendPhones(req, res, { categoryId: req.params.id });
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
app.post('/orders', verifyJwt, loadCaller, async (req, res) => {
    const orderData = { ...req.body };
    // Book only for yourself
    if (!req.myIds.includes(String(orderData.userId))) return forbidden(res);
    delete orderData._id;
    delete orderData.transactionId;
    orderData.soldStatus = false;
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
app.get('/orders', verifyJwt, loadCaller, async (req, res) => {
    if (!req.myIds.includes(String(req.query.id))) return forbidden(res);
    const orders = await orderCollections.find({ userId: req.query.id }).toArray();
    res.send(await withPurchaseStatus(orders));
})
app.delete('/orders', verifyJwt, loadCaller, async (req, res) => {
    const order = await orderCollections.findOne({ _id: toObjectId(req.query.id) }, { projection: { userId: 1 } });
    if (!order) return res.status(404).send({ message: "Order not found" });
    if (!req.myIds.includes(String(order.userId))) return forbidden(res);
    const result = await orderCollections.deleteOne({ _id: order._id });
    res.send(result);
})

/*
____________________________________________________

                WiseList section

____________________________________________________
*/


app.post('/wiseList', verifyJwt, loadCaller, async (req, res) => {
    const wiseListData = { ...req.body };
    if (!req.myIds.includes(String(wiseListData.userId))) return forbidden(res);
    delete wiseListData._id;
    wiseListData.soldStatus = false;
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
app.get('/wiseList', verifyJwt, loadCaller, async (req, res) => {
    if (!req.myIds.includes(String(req.query.id))) return forbidden(res);
    const wiseListItems = await wiselistCollection.find({ userId: req.query.id }).toArray();
    res.send(await withPurchaseStatus(wiseListItems));
})
app.delete('/wiseList', verifyJwt, loadCaller, async (req, res) => {
    const item = await wiselistCollection.findOne({ _id: toObjectId(req.query.id) }, { projection: { userId: 1 } });
    if (!item) return res.status(404).send({ message: "Wishlist item not found" });
    if (!req.myIds.includes(String(item.userId))) return forbidden(res);
    const result = await wiselistCollection.deleteOne({ _id: item._id });
    res.send(result);
})



/*
____________________________________________________

              Payment section

____________________________________________________
*/

app.post('/create-payment-intent', verifyJwt, async (req, res) => {
    const phone = await mobileCollections.findOne({ _id: toObjectId(req.body?.phoneId) }, { projection: { sellingPrice: 1, soldStatus: 1 } });
    if (!phone) return res.status(404).send({ message: "Phone not found" });
    if (phone.soldStatus) return res.status(409).send({ message: "Sorry, this phone has already been sold." });
    const amount = Math.round(Number(phone.sellingPrice) * 100);
    if (!amount || amount <= 0) {
        return res.status(400).send({ message: "Invalid price" });
    }
    if (paymentMode === 'demo') {
        return res.send({ demo: true, clientSecret: `demo_${new ObjectId()}` });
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

app.post('/payments', verifyJwt, loadCaller, async (req, res) => {
    const { phoneId, transactionId } = req.body || {};
    const fromWishList = req.query.wiseList === 'true';
    // #8 the buyer is whoever is logged in, not whoever the request names
    const buyer = await usersCollection.findOne({ _id: { $in: req.myIds.map(id => new ObjectId(id)) } });
    if (!buyer) return forbidden(res);
    const buyerId = String(buyer._id);
    if (!transactionId) return res.status(400).send({ message: "transactionId is required" });

    const phone = await mobileCollections.findOne({ _id: toObjectId(phoneId) });
    if (!phone) return res.status(404).send({ message: "Phone not found" });
    if (req.myIds.includes(String(phone.sellerDbId))) return res.status(400).send({ message: "You can't buy your own phone." });

    // The buyer must have booked it, or saved it to their wishlist
    const source = fromWishList
        ? await wiselistCollection.findOne({ phoneId: String(phone._id), userId: { $in: req.myIds } })
        : await orderCollections.findOne({ phoneId: String(phone._id), userId: { $in: req.myIds } });
    if (!source) return res.status(400).send({ message: fromWishList ? "This phone isn't in your wishlist." : "Book this phone before paying for it." });

    const amount = Number(phone.sellingPrice);
    // With real Stripe, confirm the charge actually happened, for this amount
    if (paymentMode !== 'demo') {
        const intent = await stripe.paymentIntents.retrieve(transactionId).catch(() => null);
        if (!intent || intent.status !== 'succeeded' || intent.amount !== Math.round(amount * 100)) {
            return res.status(402).send({ message: "Payment could not be verified." });
        }
    }

    // #6 mark the phone sold only if nobody bought it first (one atomic update, so two payments can't both win)
    const sale = await mobileCollections.updateOne(
        { _id: phone._id, soldStatus: { $ne: true } },
        { $set: { soldStatus: true, buyerId, buyerName: buyer.name, buyerEmail: buyer.email, soldAt: new Date() } }
    );
    if (sale.modifiedCount !== 1) return res.status(409).send({ message: "Sorry, this phone has already been sold." });

    // #7 only this buyer's booking becomes "Purchased"; other buyers' bookings show as unavailable
    if (fromWishList) {
        await wiselistCollection.deleteMany({ phoneId: String(phone._id), userId: { $in: req.myIds } });
        const existing = await orderCollections.findOne({ phoneId: String(phone._id), userId: { $in: req.myIds } });
        if (existing) {
            await orderCollections.updateOne({ _id: existing._id }, { $set: { soldStatus: true, transactionId } });
        } else {
            await orderCollections.insertOne({
                userName: buyer.name, userEmail: buyer.email, userId: buyerId, price: phone.sellingPrice, phone: phone.name,
                phoneId: String(phone._id), sellerId: phone.sellerDbId, soldStatus: true, transactionId,
            });
        }
    }
    else {
        await orderCollections.updateOne({ _id: source._id }, { $set: { soldStatus: true, transactionId } });
    }

    const result = await paymentCollection.insertOne({
        transactionId, amount, phoneId: String(phone._id), phoneName: phone.name,
        buyerId, buyerName: buyer.name, buyerEmail: buyer.email, sellerId: phone.sellerDbId,
        mode: paymentMode, paidAt: new Date(),
    });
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
