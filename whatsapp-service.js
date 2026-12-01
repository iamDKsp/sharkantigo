const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");
const http = require("http");
const QRCode = require("qrcode");
const path = require("path");
const fs = require("fs");

let sock = null;
let connectionStatus = "disconnected"; // 'disconnected', 'connecting', 'qr', 'connected'
let lastQr = null;
let isResetting = false; // flag to abort auto-reconnect during manual reset
let isConnecting = false; // prevent overlapping connectToWhatsApp calls
let reconnectDelay = 3000; // starts at 3s, doubles on each failure (max 60s)
let reconnectTimer = null;
let lastKnownWaVersion = null;

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(delay) {
  clearReconnectTimer();
  if (isResetting) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp().catch((err) => {
      console.error("Error in Baileys reconnect:", err);
      const nextDelay = reconnectDelay;
      reconnectDelay = Math.min(reconnectDelay * 2, 60000);
      scheduleReconnect(nextDelay);
    });
  }, delay);
}

function destroySocket() {
  clearReconnectTimer();
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end();
    } catch (_) {}
    sock = null;
  }
}

async function resolveWhatsAppVersion() {
  const fetchOptions =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? { signal: AbortSignal.timeout(10000) }
      : {};

  try {
    const waWeb = await fetchLatestWaWebVersion(fetchOptions);
    if (waWeb?.isLatest && Array.isArray(waWeb.version)) {
      lastKnownWaVersion = waWeb.version;
      console.log(`[WhatsApp] Versão WA Web (live): ${waWeb.version.join(".")}`);
      return waWeb.version;
    }
    console.warn(
      "[WhatsApp] fetchLatestWaWebVersion não retornou revisão atual:",
      waWeb?.error?.message || waWeb?.error || "sem detalhes"
    );
  } catch (err) {
    console.warn("[WhatsApp] Erro ao buscar versão WA Web:", err?.message || err);
  }

  if (lastKnownWaVersion) {
    console.log(`[WhatsApp] Usando última versão WA Web em cache: ${lastKnownWaVersion.join(".")}`);
    return lastKnownWaVersion;
  }

  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version)) {
      console.log(`[WhatsApp] Usando fallback fetchLatestBaileysVersion: ${fallback.version.join(".")}`);
      return fallback.version;
    }
  } catch (err) {
    console.warn("[WhatsApp] Erro no fallback fetchLatestBaileysVersion:", err?.message || err);
  }

  return undefined;
}

function clearAuthFiles() {
  const authDir = path.join(__dirname, "auth_info_baileys");
  if (fs.existsSync(authDir)) {
    const entries = fs.readdirSync(authDir);
    for (const entry of entries) {
      const fullPath = path.join(authDir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          fs.unlinkSync(fullPath); // only delete files, skip dirs like lost+found
        }
      } catch (e) {
        console.error("Error removing auth entry:", fullPath, e.message);
      }
    }
  }
}

async function connectToWhatsApp() {
  if (isResetting || isConnecting) return; // do not start a new connection during reset or active startup
  isConnecting = true;

  try {
    destroySocket();

    const authDir = path.join(__dirname, "auth_info_baileys");
    if (!fs.existsSync(authDir)) {
      fs.mkdirSync(authDir, { recursive: true });
    }
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    if (isResetting) return;

    const version = await resolveWhatsAppVersion();
    if (isResetting) return;

    const socketConfig = {
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys),
      },
      printQRInTerminal: false,
      defaultQueryTimeoutMs: undefined,
    };
    if (version) {
      socketConfig.version = version;
    }

    sock = makeWASocket(socketConfig);

    sock.ev.on("connection.update", async (update) => {
      if (isResetting) return; // ignore events during reset

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        reconnectDelay = 3000;
        connectionStatus = "qr";
        try {
          lastQr = await QRCode.toDataURL(qr);
        } catch (err) {
          console.error("Failed to generate QR data URL:", err);
        }
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMessage = lastDisconnect?.error?.message || "unknown";
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (isResetting) return;

        connectionStatus = "disconnected";
        lastQr = null;

        if (statusCode === DisconnectReason.restartRequired) {
          reconnectDelay = 3000;
          console.log(
            `Connection closed | statusCode: ${statusCode} | reason: ${errorMessage} | reconnecting: true | delay: 1000 ms`
          );
          scheduleReconnect(1000);
        } else if (shouldReconnect) {
          const delay = reconnectDelay;
          reconnectDelay = Math.min(reconnectDelay * 2, 60000); // exponential backoff, cap at 60s
          console.log(
            `Connection closed | statusCode: ${statusCode ?? "N/A"} | reason: ${errorMessage} | reconnecting: true | delay: ${delay} ms`
          );
          scheduleReconnect(delay);
        } else {
          reconnectDelay = 3000; // reset backoff on clean logout
          console.log(
            `Connection closed | statusCode: ${statusCode ?? "N/A"} | reason: ${errorMessage} | Logged out from WhatsApp. Clearing auth info and generating new QR.`
          );
          clearAuthFiles();
          scheduleReconnect(2000);
        }
      } else if (connection === "open") {
        reconnectDelay = 3000; // reset backoff on successful connection
        console.log("Opened connection successfully");
        connectionStatus = "connected";
        lastQr = null;
      } else if (connection === "connecting") {
        if (lastQr) {
          connectionStatus = "qr";
        } else {
          connectionStatus = "connecting";
        }
      }
    });

    sock.ev.on("creds.update", saveCreds);
  } finally {
    isConnecting = false;
  }
}

async function resolveWhatsAppJid(phone) {
  let clean = (phone || "").replace(/\D/g, "");
  if (!clean.startsWith("55") && (clean.length === 10 || clean.length === 11)) {
    clean = "55" + clean;
  }

  // Se não for número brasileiro (+55) ou formato fora do padrão, envia diretamente
  if (!clean.startsWith("55") || clean.length < 12 || clean.length > 13) {
    return clean + "@s.whatsapp.net";
  }

  const ddd = clean.slice(2, 4);
  const rest = clean.slice(4);
  const candidates = [];

  // No Brasil, muitas contas antigas estão registradas no WhatsApp sem o 9º dígito (8 dígitos locais).
  // Se enviarmos para o JID errado, o WhatsApp aceita mas NUNCA entrega ao cliente.
  if (rest.length === 9 && rest.startsWith("9")) {
    candidates.push(clean);                       // com 9 dígitos
    candidates.push(`55${ddd}${rest.slice(1)}`); // sem 9 dígitos
  } else if (rest.length === 8) {
    candidates.push(`55${ddd}9${rest}`);         // com 9 dígitos
    candidates.push(clean);                       // sem 9 dígitos
  } else {
    candidates.push(clean);
  }

  if (sock && typeof sock.onWhatsApp === "function") {
    try {
      const results = await sock.onWhatsApp(...candidates);
      if (Array.isArray(results) && results.length > 0) {
        const found = results.find(r => r.exists && r.jid);
        if (found) {
          console.log(`[WhatsApp] Resolvido JID para ${phone}: ${found.jid}`);
          return found.jid;
        }
      }
    } catch (err) {
      console.warn(`[WhatsApp] Falha ao consultar onWhatsApp para ${phone}:`, err.message);
    }
  }

  // Fallback se a consulta não achar
  return candidates[0] + "@s.whatsapp.net";
}

// Start WhatsApp socket connection
connectToWhatsApp().catch((err) => {
  console.error("Error in Baileys startup:", err);
  scheduleReconnect(reconnectDelay);
});

// Start HTTP server on port 3529
const server = http.createServer(async (req, res) => {
  // Enable CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname.replace(/\/+/g, '/'); // Normalize multiple slashes to a single slash

  if (pathname === "/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: connectionStatus, qr: lastQr }));
    return;
  }

  if (pathname === "/logout" && req.method === "POST") {
    try {
      // Signal all active loops to stop
      isResetting = true;
      connectionStatus = "disconnected";
      lastQr = null;

      // Destroy the current socket completely
      destroySocket();

      // Wait a moment for pending events to drain
      await new Promise(resolve => setTimeout(resolve, 500));

      // Wipe saved credentials so next connection asks for a new QR
      clearAuthFiles();

      // Re-enable connection and start fresh (reset backoff too)
      reconnectDelay = 3000;
      isResetting = false;
      scheduleReconnect(500);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
    } catch (err) {
      isResetting = false;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (pathname === "/send" && req.method === "POST") {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", async () => {
      try {
        const data = JSON.parse(body);
        const { messages } = data; // Array details: { phone, text }

        if (!messages || !Array.isArray(messages)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid payload format" }));
          return;
        }

        if (connectionStatus !== "connected" || !sock) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "WhatsApp is not connected. Scan QR Code first." }));
          return;
        }

        const logs = [];
        for (const item of messages) {
          const jid = await resolveWhatsAppJid(item.phone);
          console.log(`Sending message to: ${jid}`);
          if (item.document) {
            const docBuffer = Buffer.isBuffer(item.document)
              ? item.document
              : Buffer.from(item.document, "base64");
            await sock.sendMessage(jid, {
              document: docBuffer,
              mimetype: item.mimetype || "application/pdf",
              fileName: item.fileName || "cronograma.pdf",
              caption: item.caption || item.text || undefined,
            });
          } else {
            await sock.sendMessage(jid, { text: item.text });
          }
          logs.push({ phone: item.phone, jid, status: "sent" });
          
          // delay to mitigate anti-spam restrictions
          await new Promise(resolve => setTimeout(resolve, 2000));
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, logs }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

const PORT = process.env.PORT || 3529;
server.listen(PORT, () => {
  console.log(`WhatsApp server listening on port ${PORT}`);
});
