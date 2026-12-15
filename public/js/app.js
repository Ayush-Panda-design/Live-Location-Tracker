const token = localStorage.getItem('token');
const username = localStorage.getItem('username');

if (!token) {
  window.location.href = 'login.html';
}

document.getElementById('welcomeMsg').innerText = `Welcome, ${username}`;

document.getElementById('logoutBtn').addEventListener('click', () => {
  localStorage.removeItem('token');
  localStorage.removeItem('username');
  window.location.href = 'login.html';
});

// Sound effects via Web Audio API (no external audio files needed)
let soundEnabled = true;
let audioCtx = null;

document.getElementById('soundToggleBtn').addEventListener('click', (e) => {
  soundEnabled = !soundEnabled;
  e.target.innerText = soundEnabled ? '🔊 Sound ON' : '🔇 Sound OFF';
});

function playPrankSound(soundType) {
  if (!soundEnabled) return;
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return;
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  const now = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain);
  gain.connect(audioCtx.destination);

  if (soundType === 'honk') {
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(340, now);
    osc.frequency.setValueAtTime(280, now + 0.12);
    gain.gain.setValueAtTime(0.15, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
    osc.start(now);
    osc.stop(now + 0.35);
  } else if (soundType === 'boing') {
    osc.type = 'sine';
    osc.frequency.setValueAtTime(180, now);
    osc.frequency.exponentialRampToValueAtTime(620, now + 0.25);
    gain.gain.setValueAtTime(0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
    osc.start(now);
    osc.stop(now + 0.3);
  } else if (soundType === 'chirp') {
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(900, now);
    osc.frequency.exponentialRampToValueAtTime(1400, now + 0.12);
    gain.gain.setValueAtTime(0.15, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    osc.start(now);
    osc.stop(now + 0.18);
  } else {
    // splat
    osc.type = 'square';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(70, now + 0.2);
    gain.gain.setValueAtTime(0.15, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    osc.start(now);
    osc.stop(now + 0.22);
  }
}

// Collapsible Chaos Panel & Fit All Players
document.getElementById('togglePanelBtn').addEventListener('click', (e) => {
  const body = document.getElementById('gamePanelBody');
  const collapsed = body.classList.toggle('collapsed');
  e.target.innerText = collapsed ? '+' : '−';
});

document.getElementById('fitAllBtn').addEventListener('click', () => {
  const latLngs = Object.values(markers).map((m) => m.getLatLng());
  if (latLngs.length === 0) return;
  if (latLngs.length === 1) {
    map.flyTo(latLngs[0], 15);
  } else {
    map.fitBounds(L.latLngBounds(latLngs), { padding: [50, 50] });
  }
});

// Initialize Map
const map = L.map('map').setView([0, 0], 2);
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '&copy; OpenStreetMap contributors'
}).addTo(map);

const markers = {};
const playerMeta = {}; // { [userId]: { username, roast, customStatus } }
let centeredOnce = false;
let isAdmin = false;
let latestBoard = [];

// Initialize Socket.io
const socket = io({
  auth: { token }
});

socket.on('connect_error', (err) => {
  console.error('Socket connection error:', err.message);
  if (err.message === 'Authentication error') {
    localStorage.removeItem('token');
    window.location.href = 'login.html';
  }
});

socket.on('connect', () => {
  console.log('Connected to socket server');

  if (navigator.geolocation) {
    navigator.geolocation.watchPosition(
      (position) => {
        const { latitude, longitude } = position.coords;
        socket.emit('send-location', { lat: latitude, lng: longitude });

        updateMarker('me', latitude, longitude, `${username} (You)`, true);
        if (!centeredOnce) {
          map.setView([latitude, longitude], 15);
          centeredOnce = true;
        }
      },
      (error) => {
        console.error('Geolocation error:', error);
        alert('Please enable location permission to use this feature.');
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 }
    );
  } else {
    alert('Geolocation is not supported by this browser.');
  }
});

socket.on('auth-info', ({ isAdmin: adminFlag }) => {
  isAdmin = !!adminFlag;
  renderLeaderboard(latestBoard);
});

socket.on('active-players', (players) => {
  if (!Array.isArray(players)) return;
  players.forEach((p) => {
    if (p.username === username) return;
    playerMeta[p.userId] = {
      username: p.username,
      roast: p.roast || '📍 Chilling',
      customStatus: p.customStatus || '',
    };
    updateMarker(p.userId, p.lat, p.lng, p.username, false);
  });
});

socket.on('location-update', (data) => {
  if (data.username === username) return;
  if (!playerMeta[data.userId]) {
    playerMeta[data.userId] = { username: data.username, roast: '📍 Chilling', customStatus: '' };
  }
  updateMarker(data.userId, data.lat, data.lng, data.username, false);
});

socket.on('player-status', ({ userId, username: uName, roast, customStatus }) => {
  const key = uName === username ? 'me' : userId;
  playerMeta[key] = { username: uName, roast, customStatus };
  if (markers[key]) {
    markers[key].setTooltipContent(formatTooltip(uName === username ? `${uName} (You)` : uName, key));
    if (key !== 'me') {
      markers[key].setPopupContent(buildPrankPopup(userId, uName));
    }
  }
});

socket.on('game-leaderboard', (board) => {
  renderLeaderboard(board);
});

socket.on('prank-event', (evt) => {
  showToast(evt.message);
  addChaosFeedItem(evt.message);
  playPrankSound(evt.sound);
  renderLeaderboard(evt.leaderboard);

  const targetKey = evt.targetUsername === username ? 'me' : evt.targetUserId;
  const targetMarker = markers[targetKey];
  if (targetMarker) {
    spawnFloatingEmoji(targetMarker.getLatLng(), evt.emoji);
  }
});

socket.on('user-disconnected', (data) => {
  if (markers[data.userId]) {
    map.removeLayer(markers[data.userId]);
    delete markers[data.userId];
  }
});

// Status pills
document.querySelectorAll('.status-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.status-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    socket.emit('set-status', btn.dataset.status);
  });
});

function formatTooltip(displayName, key) {
  const meta = playerMeta[key];
  if (!meta) return displayName;
  const tag = meta.customStatus || meta.roast;
  return tag ? `${displayName} • ${tag}` : displayName;
}

function buildPrankPopup(userId, targetName) {
  const meta = playerMeta[userId] || {};
  const statusLine = meta.customStatus || meta.roast || '📍 Chilling';
  const container = document.createElement('div');
  container.className = 'prank-popup';
  container.innerHTML = `
    <strong>${escapeHtml(targetName)}</strong>
    <div class="prank-popup-roast">${escapeHtml(statusLine)}</div>
    <div class="prank-btn-grid">
      <button class="prank-btn" data-type="pie">🥧 Pie</button>
      <button class="prank-btn" data-type="honk">📢 Honk</button>
      <button class="prank-btn" data-type="banana">🍌 Banana</button>
      <button class="prank-btn" data-type="pigeon">🐦 Pigeon</button>
    </div>
  `;
  container.querySelectorAll('.prank-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      socket.emit('throw-prank', { targetUserId: userId, type: btn.dataset.type });
    });
  });
  return container;
}

function createPlayerIcon(isSelf) {
  return L.divIcon({
    className: 'player-pin-wrapper',
    html: `<div class="player-pin ${isSelf ? 'self' : 'friend'}"></div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

function updateMarker(id, lat, lng, displayName, isSelf) {
  const tooltipText = formatTooltip(displayName, id);
  if (markers[id]) {
    markers[id].setLatLng([lat, lng]);
    markers[id].setTooltipContent(tooltipText);
  } else {
    const marker = L.marker([lat, lng], { icon: createPlayerIcon(isSelf) }).addTo(map);
    marker.bindTooltip(tooltipText, { permanent: true, direction: 'top', offset: [0, -10] });
    if (!isSelf) {
      marker.bindPopup(buildPrankPopup(id, displayName));
    }
    markers[id] = marker;
  }
}

function spawnFloatingEmoji(latlng, emoji) {
  const icon = L.divIcon({
    className: 'floating-emoji-wrapper',
    html: `<div class="floating-emoji">${emoji}</div>`,
    iconSize: [32, 32],
    iconAnchor: [16, 24],
  });
  const tempMarker = L.marker(latlng, { icon, interactive: false }).addTo(map);
  setTimeout(() => map.removeLayer(tempMarker), 1400);
}

function showToast(msg) {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = 'chaos-toast';
  toast.innerText = msg;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3500);
}

function addChaosFeedItem(msg) {
  const feed = document.getElementById('chaosFeed');
  if (feed.querySelector('.empty-note')) feed.innerHTML = '';
  const item = document.createElement('div');
  item.className = 'chaos-feed-item';
  item.innerText = msg;
  feed.prepend(item);
  while (feed.children.length > 6) {
    feed.removeChild(feed.lastChild);
  }
}

function renderLeaderboard(board) {
  latestBoard = board || [];
  const list = document.getElementById('leaderboardList');
  if (!latestBoard.length) {
    list.innerHTML = '<div class="empty-note">Waiting for players...</div>';
    return;
  }
  list.innerHTML = '';
  latestBoard.forEach((p, idx) => {
    const row = document.createElement('div');
    row.className = 'leaderboard-row';
    row.style.cursor = 'pointer';
    row.title = 'Click to locate on map';
    row.addEventListener('click', () => {
      const key = p.username === username ? 'me' : p.userId;
      if (markers[key]) {
        map.flyTo(markers[key].getLatLng(), 15);
        if (key !== 'me') markers[key].openPopup();
      }
    });
    const nameSpan = document.createElement('span');
    nameSpan.innerText = `${idx + 1}. ${p.username}`;

    const rightSpan = document.createElement('span');
    const scoreSpan = document.createElement('span');
    scoreSpan.innerText = `🥧 ${p.hitsGiven} · 💥 ${p.hitsReceived}`;
    rightSpan.appendChild(scoreSpan);

    if (isAdmin && p.username !== username) {
      const removeBtn = document.createElement('button');
      removeBtn.className = 'remove-player-btn';
      removeBtn.innerText = '✕';
      removeBtn.title = `Remove ${p.username} from board`;
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        socket.emit('remove-player', p.userId);
      });
      rightSpan.appendChild(removeBtn);
    }

    row.appendChild(nameSpan);
    row.appendChild(rightSpan);
    list.appendChild(row);
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
