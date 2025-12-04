// --- IMPORTS ---
const { onRequest } = require("firebase-functions/v2/https");
const functions = require("firebase-functions"); // Needed for Database Triggers (Notifications)
const admin = require("firebase-admin");
const Razorpay = require("razorpay");
const crypto = require("crypto");
const cors = require("cors")({ origin: true });

// Initialize Firebase Admin (Required for Notifications)
admin.initializeApp();

// ---------------- YOUR RAZORPAY KEYS ----------------
const KEY_ID = "rzp_live_RlxvpfsAXcLMfc"; 
const KEY_SECRET = "KE5CbJB6tBYZ3bMOJE65Z6pS";
// ----------------------------------------------------

const razorpay = new Razorpay({
  key_id: KEY_ID,
  key_secret: KEY_SECRET,
});

// ================= 1. CREATE ORDER (HTTPS) =====================
exports.createOrder = onRequest((req, res) => {
  cors(req, res, async () => {
    
    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    try {
      const amountRupees = Number(req.body.amount);

      if (!amountRupees || amountRupees <= 0) {
        return res.status(400).json({ error: "Invalid amount" });
      }

      const order = await razorpay.orders.create({
        amount: Math.round(amountRupees * 100),   // rupees -> paise
        currency: "INR",
        receipt: "receipt_" + Date.now(),
      });

      return res.json({
        orderId: order.id,
        amount: order.amount,
        key: KEY_ID
      });
    } catch (err) {
      console.error("Order Error:", err);
      res.status(500).json({ error: err.message });
    }
  });
});

// ================= 2. VERIFY PAYMENT (HTTPS) =====================
exports.verifyPayment = onRequest((req, res) => {
  cors(req, res, async () => {

    if (req.method !== "POST") {
      return res.status(405).send("Method Not Allowed");
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const hmac = crypto.createHmac("sha256", KEY_SECRET);
    hmac.update(razorpay_order_id + "|" + razorpay_payment_id);

    const digest = hmac.digest("hex");

    if (digest === razorpay_signature) {
      return res.json({ success: true });
    }

    return res.status(400).json({ success: false });
  });
});

// ================= 3. NOTIFICATION TRIGGERS (DATABASE) =====================

// A. New Rental Request -> Notify Owner
exports.sendRequestNotification = functions.database.ref('/rentals/{rentalId}')
    .onCreate(async (snapshot, context) => {
        const rental = snapshot.val();
        const lenderId = rental.lenderId;

        // Get the Owner's Token
        const lenderSnapshot = await admin.database().ref(`/users/${lenderId}`).once('value');
        const lenderData = lenderSnapshot.val();

        if (!lenderData || !lenderData.fcmToken) {
            console.log("No token found for user:", lenderId);
            return;
        }

        // Fetch Item Name for the alert
        const itemSnapshot = await admin.database().ref(`/items/${rental.itemId}`).once('value');
        const itemName = itemSnapshot.exists() ? itemSnapshot.val().itemName : "your item";

        const payload = {
            notification: {
                title: "New Rental Request! 🔔",
                body: `Someone wants to rent "${itemName}". Tap to view.`,
                sound: "default"
            },
            data: {
                click_action: "FLUTTER_NOTIFICATION_CLICK",
                screen: "dashboard",
                rentalId: context.params.rentalId
            }
        };

        return admin.messaging().sendToDevice(lenderData.fcmToken, payload);
    });

// B. Payment Received -> Notify Owner
exports.sendPaymentNotification = functions.database.ref('/rentals/{rentalId}')
    .onUpdate(async (change, context) => {
        const before = change.before.val();
        const after = change.after.val();

        // Only trigger if status changed to 'accepted'
        if (before.status !== 'accepted' && after.status === 'accepted') {
            const lenderId = after.lenderId;
            
            const lenderSnapshot = await admin.database().ref(`/users/${lenderId}`).once('value');
            const lenderData = lenderSnapshot.val();
            
            if (!lenderData || !lenderData.fcmToken) return;

            const payload = {
                notification: {
                    title: "Payment Received! 💰",
                    body: "The renter has paid. Tap to arrange handover.",
                    sound: "default"
                },
                data: {
                    click_action: "FLUTTER_NOTIFICATION_CLICK",
                    screen: "dashboard"
                }
            };

            return admin.messaging().sendToDevice(lenderData.fcmToken, payload);
        }
    });

// C. New Chat Message -> Notify Recipient
exports.sendChatNotification = functions.database.ref('/chats/{chatId}/{messageId}')
    .onCreate(async (snapshot, context) => {
        const message = snapshot.val();
        const chatId = context.params.chatId; // chatId is the rentalId
        const senderId = message.senderId;

        // 1. Get Rental info to find the OTHER person
        const rentalSnapshot = await admin.database().ref(`/rentals/${chatId}`).once('value');
        if (!rentalSnapshot.exists()) return;
        
        const rental = rentalSnapshot.val();
        
        // 2. Determine who should get the notification
        let recipientId;
        if (senderId === rental.renterId) {
            recipientId = rental.lenderId; // Sender is Renter -> Notify Owner
        } else {
            recipientId = rental.renterId; // Sender is Owner -> Notify Renter
        }

        const recipientSnapshot = await admin.database().ref(`/users/${recipientId}`).once('value');
        const recipientData = recipientSnapshot.val();

        if (!recipientData || !recipientData.fcmToken) return;

        const payload = {
            notification: {
                title: "New Message 💬",
                body: message.text, 
                sound: "default"
            },
             data: {
                click_action: "FLUTTER_NOTIFICATION_CLICK",
                screen: "chat",
                chatId: chatId
            }
        };

        return admin.messaging().sendToDevice(recipientData.fcmToken, payload);
    });