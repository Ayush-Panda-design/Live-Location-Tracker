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

const ADMIN_EMAIL = 'ayushnetwok25@gmail.com';

    const isAdmin = rawEmail === ADMIN_EMAIL;
    const token = jwt.sign({ userId: user._id, username: user.username, email: user.email, isAdmin }, process.env.JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, username: user.username, isAdmin });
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

    const isAdmin = (user.email || '').toLowerCase() === 'ayushnetwok25@gmail.com';
    const token = jwt.sign(
      { userId: user._id, username: user.username, email: user.email, isAdmin },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({ token, username: user.username, isAdmin });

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

// Game State (Pie Throw + Honk + Auto-Roast)
const playerStats = new Map();
const PRANK_TYPES = {
  pie: { emoji: '🥧', verb: 'splatted a pie on', sound: 'splat' },
  honk: { emoji: '📢', verb: 'HONKED at', sound: 'honk' },
  banana: { emoji: '🍌', verb: 'dropped a banana peel under', sound: 'boing' },
  pigeon: { emoji: '🐦', verb: 'sent a tactical pigeon to', sound: 'chirp' },
};

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getOrCreatePlayer(userId, username) {
  if (!playerStats.has(userId)) {
    playerStats.set(userId, {
      userId,
      username,
      hitsGiven: 0,
      hitsReceived: 0,
      roast: '📍 Just spawned',
      customStatus: '',
      lastLat: null,
      lastLng: null,
      lastTime: 0,
      lastMovedAt: Date.now(),
      lastMovedLat: null,
      lastMovedLng: null,
      lastPrankAt: 0,
    });
  }
  const p = playerStats.get(userId);
  p.username = username;
  return p;
}

function getLeaderboard() {
  return Array.from(playerStats.values())
    .map((p) => ({
      userId: p.userId,
      username: p.username,
      hitsGiven: p.hitsGiven,
      hitsReceived: p.hitsReceived,
      roast: p.roast,
      customStatus: p.customStatus,
    }))
    .sort((a, b) => b.hitsGiven - a.hitsGiven || a.hitsReceived - b.hitsReceived)
    .slice(0, 8);
}

function computeAutoRoast(player, lat, lng, now) {
  if (player.lastMovedLat === null) {
    player.lastMovedLat = lat;
    player.lastMovedLng = lng;
    player.lastMovedAt = now;
    player.lastLat = lat;
    player.lastLng = lng;
    player.lastTime = now;
    return '📍 Ready for chaos';
  }

  const stepDist = haversineMeters(player.lastLat, player.lastLng, lat, lng);
  const dtSec = Math.max((now - player.lastTime) / 1000, 0.1);
  const speedKmh = (stepDist / dtSec) * 3.6;

  const anchorDist = haversineMeters(player.lastMovedLat, player.lastMovedLng, lat, lng);
  if (anchorDist > 15) {
    player.lastMovedLat = lat;
    player.lastMovedLng = lng;
    player.lastMovedAt = now;
  }

  player.lastLat = lat;
  player.lastLng = lng;
  player.lastTime = now;

  if (speedKmh > 30 && dtSec >= 1) {
    return '🚀 Running from responsibilities';
  }
  if (now - player.lastMovedAt > 180000) {
    return '🛋️ Certified Couch Potato';
  }
  if (anchorDist > 15) {
    return '🏃 Actually touching grass';
  }
  return player.roast || '📍 Chilling';
}

// Socket.io Events
io.on('connection', (socket) => {
  const { userId, username, isAdmin } = socket.user;
  console.log(`User connected: ${username} (${socket.id})`);

  const player = getOrCreatePlayer(userId, username);
  player.online = true;

  socket.emit('auth-info', { isAdmin: !!isAdmin });

  // Send all currently online players' last known locations to the newly connected user
  const activePlayers = Array.from(playerStats.values())
    .filter((p) => p.online && p.userId !== userId && typeof p.lastLat === 'number' && typeof p.lastLng === 'number')
    .map((p) => ({
      userId: p.userId,
      username: p.username,
      lat: p.lastLat,
      lng: p.lastLng,
      roast: p.roast,
      customStatus: p.customStatus,
    }));
  socket.emit('active-players', activePlayers);
  io.emit('game-leaderboard', getLeaderboard());

  socket.on('send-location', async (data) => {
    if (typeof data?.lat !== 'number' || typeof data?.lng !== 'number') return;

    const now = Date.now();
    const roast = computeAutoRoast(player, data.lat, data.lng, now);
    if (roast !== player.roast) {
      player.roast = roast;
      io.emit('player-status', {
        userId,
        username,
        roast: player.roast,
        customStatus: player.customStatus,
      });
    }

    const locationData = {
      userId,
      username,
      lat: data.lat,
      lng: data.lng,
      timestamp: now
    };

    // Always broadcast live location immediately over Socket.io
    io.emit('location-update', locationData);

    // Also send to Kafka for async DB persistence
    await sendLocationUpdate(locationData);
  });

  socket.on('remove-player', (targetUserId) => {
    if (!isAdmin || !targetUserId || targetUserId === userId) return;
    const target = playerStats.get(targetUserId);
    if (!target) return;

    const removedName = target.username;
    playerStats.delete(targetUserId);
    io.emit('user-disconnected', { userId: targetUserId });
    io.emit('game-leaderboard', getLeaderboard());
    io.emit('prank-event', {
      fromUserId: userId,
      fromUsername: username,
      targetUserId,
      targetUsername: removedName,
      type: 'kick',
      emoji: '🗑️',
      sound: 'splat',
      message: `🗑️ ${username} removed ${removedName} from the board!`,
      leaderboard: getLeaderboard(),
    });
  });

  socket.on('throw-prank', ({ targetUserId, type }) => {
    const prank = PRANK_TYPES[type];
    if (!prank || !targetUserId || targetUserId === userId) return;

    const now = Date.now();
    if (now - player.lastPrankAt < 1200) return; // 1.2s anti-spam cooldown
    player.lastPrankAt = now;

    const target = playerStats.get(targetUserId);
    if (!target) return;

    player.hitsGiven += 1;
    target.hitsReceived += 1;

    io.emit('prank-event', {
      fromUserId: userId,
      fromUsername: username,
      targetUserId,
      targetUsername: target.username,
      type,
      emoji: prank.emoji,
      sound: prank.sound,
      message: `${prank.emoji} ${username} ${prank.verb} ${target.username}!`,
      leaderboard: getLeaderboard(),
    });
  });

  socket.on('set-status', (statusText) => {
    if (typeof statusText !== 'string') return;
    player.customStatus = statusText.trim().slice(0, 40);
    io.emit('player-status', {
      userId,
      username,
      roast: player.roast,
      customStatus: player.customStatus,
    });
  });

  socket.on('disconnect', () => {
    console.log(`User disconnected: ${username}`);
    player.online = false;
    io.emit('user-disconnected', { userId });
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
