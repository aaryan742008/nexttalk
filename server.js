const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ─── In-Memory State ────────────────────────────────────────────────────────
const waitingQueue = []; // Array of { socketId, gender, preferredGender, country }
const activeRooms = new Map(); // roomId → { userA, userB }
const userRooms = new Map(); // socketId → roomId
const recentPairs = new Map(); // socketId → Set of socketIds (to avoid repeat matching)

// ─── Matchmaking Logic ───────────────────────────────────────────────────────
function scoreMatch(a, b) {
  let score = 0;

  const genderMatch =
    (a.preferredGender === 'any' || a.preferredGender === b.gender) &&
    (b.preferredGender === 'any' || b.preferredGender === a.gender);
  if (genderMatch) score += 10;

  const countryMatch =
    (a.country === 'Any Country' || b.country === 'Any Country' || a.country === b.country);
  if (countryMatch) score += 5;

  // Avoid repeat pairs
  const aRecent = recentPairs.get(a.socketId) || new Set();
  if (aRecent.has(b.socketId)) score -= 20;

  return score;
}

function findMatch(newUser) {
  if (waitingQueue.length === 0) return null;

  let bestMatch = null;
  let bestScore = -Infinity;

  for (const candidate of waitingQueue) {
    if (candidate.socketId === newUser.socketId) continue;
    const score = scoreMatch(newUser, candidate);
    if (score > bestScore) {
      bestScore = score;
      bestMatch = candidate;
    }
  }

  return bestMatch;
}

function removeFromQueue(socketId) {
  const idx = waitingQueue.findIndex(u => u.socketId === socketId);
  if (idx !== -1) waitingQueue.splice(idx, 1);
}

function trackRecentPair(a, b) {
  if (!recentPairs.has(a)) recentPairs.set(a, new Set());
  if (!recentPairs.has(b)) recentPairs.set(b, new Set());
  recentPairs.get(a).add(b);
  recentPairs.get(b).add(a);
  // Clean up after 5 minutes
  setTimeout(() => {
    recentPairs.get(a)?.delete(b);
    recentPairs.get(b)?.delete(a);
  }, 5 * 60 * 1000);
}

function createRoom(userA, userB) {
  const roomId = uuidv4();
  activeRooms.set(roomId, { userA: userA.socketId, userB: userB.socketId });
  userRooms.set(userA.socketId, roomId);
  userRooms.set(userB.socketId, roomId);
  trackRecentPair(userA.socketId, userB.socketId);

  // Notify both users
  io.to(userA.socketId).emit('matched', {
    roomId,
    initiator: true,
    partner: { country: userB.country, gender: userB.gender }
  });
  io.to(userB.socketId).emit('matched', {
    roomId,
    initiator: false,
    partner: { country: userA.country, gender: userA.gender }
  });
}

function leaveRoom(socketId) {
  const roomId = userRooms.get(socketId);
  if (!roomId) return;

  const room = activeRooms.get(roomId);
  if (room) {
    const partnerId = room.userA === socketId ? room.userB : room.userA;
    io.to(partnerId).emit('partner_left');
    userRooms.delete(partnerId);
  }

  userRooms.delete(socketId);
  activeRooms.delete(roomId);
}

// ─── Socket Events ────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`✅ Connected: ${socket.id}`);

  // User wants to find a match
  socket.on('find_match', ({ gender, preferredGender, country }) => {
    leaveRoom(socket.id);
    removeFromQueue(socket.id);

    const user = { socketId: socket.id, gender, preferredGender, country };
    const match = findMatch(user);

    if (match) {
      removeFromQueue(match.socketId);
      createRoom(user, match);
    } else {
      waitingQueue.push(user);
      socket.emit('searching');
    }
  });

  // WebRTC Signaling - forward to partner
  socket.on('webrtc_offer', ({ offer }) => {
    const roomId = userRooms.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    const partnerId = room?.userA === socket.id ? room.userB : room.userA;
    if (partnerId) io.to(partnerId).emit('webrtc_offer', { offer });
  });

  socket.on('webrtc_answer', ({ answer }) => {
    const roomId = userRooms.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    const partnerId = room?.userA === socket.id ? room.userB : room.userA;
    if (partnerId) io.to(partnerId).emit('webrtc_answer', { answer });
  });

  socket.on('ice_candidate', ({ candidate }) => {
    const roomId = userRooms.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    const partnerId = room?.userA === socket.id ? room.userB : room.userA;
    if (partnerId) io.to(partnerId).emit('ice_candidate', { candidate });
  });

  // Chat message
  socket.on('chat_message', ({ text }) => {
    const roomId = userRooms.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    const partnerId = room?.userA === socket.id ? room.userB : room.userA;
    if (partnerId) io.to(partnerId).emit('chat_message', { text });
  });

  // User clicks Next / disconnects
  socket.on('next', () => {
    leaveRoom(socket.id);
    removeFromQueue(socket.id);
    // Put back in queue
    socket.emit('searching');
    waitingQueue.push({
      socketId: socket.id,
      gender: 'any', preferredGender: 'any', country: 'Any Country'
    });
  });

  socket.on('leave', () => {
    leaveRoom(socket.id);
    removeFromQueue(socket.id);
  });

  socket.on('disconnect', () => {
    console.log(`❌ Disconnected: ${socket.id}`);
    leaveRoom(socket.id);
    removeFromQueue(socket.id);
    recentPairs.delete(socket.id);
  });
});

// Health check
app.get('/', (req, res) => res.json({ status: 'NexTalk backend running 🚀' }));

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`🚀 NexTalk server on port ${PORT}`));