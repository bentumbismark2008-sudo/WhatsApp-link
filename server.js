import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth_info');

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

// Health check endpoint for Render
app.get('/healthz', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// Track active Baileys socket per browser client
const sessions = new Map();

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function clearAuthFolder(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function createWhatsAppSession(socket, { mode, phoneNumber }) {
  const sessionId = socket.id;
  const sessionPath = path.join(AUTH_DIR, sessionId);

  // Clean up any previous socket for this client
  if (sessions.has(sessionId)) {
    try {
      sessions.get(sessionId).end();
    } catch (_) {}
    sessions.delete(sessionId);
  }

  // Start fresh for a new QR/pairing attempt
  clearAuthFolder(sessionPath);
  ensureDir(sessionPath);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['LinkWA Web', 'Chrome', '1.0.0']
    });

    sessions.set(sessionId, sock);
    sock.ev.on('creds.update', saveCreds);

    // Handle Pairing Code Mode
    if (mode === 'pairing') {
      const cleaned = (phoneNumber || '').replace(/[^0-9]/g, '');
      if (!cleaned || cleaned.length < 8) {
        socket.emit('wa-error', 'Please enter a valid phone number with country code.');
        return;
      }

      // Wait briefly for the socket to initialize before requesting pairing code
      setTimeout(async () => {
        try {
          if (!sock.authState.creds.registered) {
            const code = await sock.requestPairingCode(cleaned);
            socket.emit('pairing-code', code);
          }
        } catch (err) {
          socket.emit('wa-error', 'Failed to generate pairing code: ' + err.message);
        }
      }, 2500);
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && mode === 'qr') {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 });
          socket.emit('qr-code', qrDataUrl);
        } catch (err) {
          socket.emit('wa-error', 'Failed to render QR code.');
        }
      }

      if (connection === 'open') {
        const user = sock.user || {};
        socket.emit('wa-linked', {
          id: user.id || 'Connected',
          name: user.name || 'WhatsApp Account'
        });
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (!shouldReconnect) {
          socket.emit('wa-status', 'Logged out. Session cleared.');
          clearAuthFolder(sessionPath);
          sessions.delete(sessionId);
        } else {
          socket.emit('wa-status', 'Connection interrupted. Try again if not linked.');
        }
      }
    });
  } catch (err) {
    socket.emit('wa-error', 'Server error: ' + err.message);
  }
}

io.on('connection', (socket) => {
  socket.on('start-qr', () => {
    socket.emit('wa-status', 'Generating live QR code...');
    createWhatsAppSession(socket, { mode: 'qr' });
  });

  socket.on('start-pairing', ({ phoneNumber }) => {
    socket.emit('wa-status', 'Requesting 8-digit pairing code...');
    createWhatsAppSession(socket, { mode: 'pairing', phoneNumber });
  });

  socket.on('unlink', () => {
    const sessionId = socket.id;
    const sock = sessions.get(sessionId);
    if (sock) {
      sock.logout().catch(() => {});
      sessions.delete(sessionId);
    }
    clearAuthFolder(path.join(AUTH_DIR, sessionId));
    socket.emit('wa-unlinked');
  });

  socket.on('disconnect', () => {
    // Keep session folder intact if you want persistent single-bot behavior
    const sock = sessions.get(socket.id);
    if (sock) {
      try {
        sock.end();
      } catch (_) {}
      sessions.delete(socket.id);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`LinkWA server running on http://0.0.0.0:${PORT}`);
});
