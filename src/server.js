require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const path = require('path');

const User = require('./models/User');
const { connectProducer, sendLocationUpdate } = require('./kafka/producer');
const { startConsumers } = require('./kafka/consumer');
const { createClient } = require('redis');
const { createAdapter } = require('@socket.io/redis-adapter');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
  }
});

// Setup Redis Adapter for Socket.io (only when REDIS_URL is configured)
if (process.env.REDIS_URL) {
  const pubClient = createClient({ url: process.env.REDIS_URL });
  const subClient = pubClient.duplicate();

  pubClient.on('error', (err) => console.error('Redis pubClient error:', err.message));
  subClient.on('error', (err) => console.error('Redis subClient error:', err.message));

  Promise.all([pubClient.connect(), subClient.connect()])
    .then(() => {
      io.adapter(createAdapter(pubClient, subClient));
      console.log('Redis Adapter connected to Socket.io');
    })
    .catch((err) => {
      console.error('Redis connection failed (Socket.io running without Redis adapter):', err.message);
    });
} else {
  console.log('REDIS_URL not set; Socket.io running without Redis adapter');
}

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// Connect to MongoDB (cached & awaited for both persistent and serverless environments)
let dbConnectPromise = null;
async function connectDB() {
  if (mongoose.connection.readyState === 1) return;
  if (!process.env.MONGODB_URI) {
    throw new Error('Server configuration error: MONGODB_URI is missing.');
  }
  if (!dbConnectPromise) {
    dbConnectPromise = mongoose
      .connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 })
      .then((conn) => {
        console.log('MongoDB connected');
        return conn;
      })
      .catch((err) => {
        dbConnectPromise = null;
        throw err;
      });
  }
  await dbConnectPromise;
}

connectDB().catch((err) => console.error('MongoDB connection error:', err.message));

// Auth Routes
app.post('/api/auth/signup', async (req, res) => {
  try {
    const rawUsername = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!rawUsername || !rawEmail || !password) {
      return res.status(400).json({ error: 'Username, email, and password are required.' });
    }

    // Password Rule: Min 8 chars, at least 1 letter and 1 number (any characters allowed)
    const passwordRegex = /^(?=.*[A-Za-z])(?=.*\d).{8,}$/;
    if (!passwordRegex.test(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long and contain at least one letter and one number.' });
    }

    if (!process.env.JWT_SECRET) {
      console.error('Signup Error: JWT_SECRET is not configured');
      return res.status(500).json({ error: 'Server configuration error: JWT_SECRET is missing.' });
    }

    await connectDB();

    const existingUser = await User.findOne({ $or: [{ username: rawUsername }, { email: rawEmail }] });
    if (existingUser) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = new User({ username: rawUsername, email: rawEmail, password: hashedPassword });
    await user.save();

    const token = jwt.sign({ userId: user._id, username: user.username }, process.env.JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, username: user.username });
  } catch (error) {
    console.error('Signup Error:', error);
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message || 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    await connectDB();

    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    const user = await User.findOne({
      $or: [{ username }, { email }]
    });

    if (!user) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { userId: user._id, username: user.username },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({ token, username: user.username });

  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Socket.io Middleware for Authentication
io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) {
    return next(new Error('Authentication error'));
  }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    socket.user = decoded;
    next();
  } catch (err) {
    next(new Error('Authentication error'));
  }
});

// Socket.io Events
io.on('connection', (socket) => {
  console.log(`User connected: ${socket.user.username} (${socket.id})`);

  socket.on('send-location', async (data) => {
    if (!data.lat || !data.lng) return;

    const locationData = {
      userId: socket.user.userId,
      username: socket.user.username,
      lat: data.lat,
      lng: data.lng,
      timestamp: Date.now()
    };

    // Send to Kafka
    await sendLocationUpdate(locationData);
  });

  socket.on('disconnect', () => {
    console.log(`User disconnected: ${socket.user.username}`);
    // Optional: Notify others that user is offline to remove marker
    io.emit('user-disconnected', { userId: socket.user.userId });
  });
});

const PORT = process.env.PORT || 3000;
const startServer = async () => {
  try {
    await connectProducer();
    await startConsumers(io);
  } catch (err) {
    console.error('Kafka initialization failed:', err.message);
    // Server still starts even if Kafka is down
  }

  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
};


startServer().catch(console.error);
