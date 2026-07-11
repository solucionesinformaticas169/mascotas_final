const fs = require("fs");
const path = require("path");
const express = require("express");
const admin = require("firebase-admin");
require("dotenv").config();

const app = express();
app.use(express.json({ limit: "1mb" }));

const port = Number(process.env.PORT || 3001);
const dbUrl = process.env.FIREBASE_DATABASE_URL;
const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
const webhookToken = process.env.TTN_WEBHOOK_TOKEN || "";
const allowLegacySessionCurrent =
  String(process.env.ALLOW_LEGACY_SESSION_CURRENT || "true").toLowerCase() === "true";

if (!dbUrl) {
  throw new Error("Falta FIREBASE_DATABASE_URL en el archivo .env");
}

const serviceAccount = loadServiceAccount();

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: dbUrl,
});

const db = admin.database();

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "ttn-firebase-webhook" });
});

app.post("/sessions/start", async (req, res) => {
  try {
    const collarId = cleanString(req.body?.collarId);
    const sessionId = cleanString(req.body?.sessionId);
    const startedBy = cleanString(req.body?.startedBy) || "app";

    if (!collarId || !sessionId) {
      return res.status(400).json({ ok: false, error: "missing collarId or sessionId" });
    }

    const nowMs = Date.now();
    const sessionsSnap = await db.ref(`collares/${collarId}/sessions`).get();
    const sessions = sessionsSnap.exists() ? sessionsSnap.val() || {} : {};
    const activeSessionIds = Object.keys(sessions)
      .filter((key) => sessions[key] && sessions[key].status === "active");

    const updates = {};
    for (const activeSessionId of activeSessionIds) {
      if (activeSessionId === sessionId) {
        continue;
      }

      updates[`collares/${collarId}/sessions/${activeSessionId}/status`] = "finished";
      updates[`collares/${collarId}/sessions/${activeSessionId}/endedAt`] =
        sessions[activeSessionId].endedAt ?? nowMs;
    }

    updates[`collares/${collarId}/sessions/${sessionId}/sessionId`] = sessionId;
    updates[`collares/${collarId}/sessions/${sessionId}/startedAt`] = nowMs;
    updates[`collares/${collarId}/sessions/${sessionId}/startedBy`] = startedBy;
    updates[`collares/${collarId}/sessions/${sessionId}/status`] = "active";
    updates[`collares/${collarId}/current`] = {
      active: true,
      by: startedBy,
      sessionId,
      ts: nowMs,
    };

    await db.ref().update(updates);

    return res.json({
      ok: true,
      collarId,
      sessionId,
      startedBy,
      closedSessions: activeSessionIds.filter((key) => key !== sessionId),
    });
  } catch (error) {
    console.error("Start session error:", error);
    return res.status(500).json({
      ok: false,
      error: error.message || "internal error",
    });
  }
});

app.post("/sessions/finish", async (req, res) => {
  try {
    const collarId = cleanString(req.body?.collarId);
    const sessionId = cleanString(req.body?.sessionId);

    if (!collarId || !sessionId) {
      return res.status(400).json({ ok: false, error: "missing collarId or sessionId" });
    }

    const nowMs = Date.now();
    const updates = {
      [`collares/${collarId}/sessions/${sessionId}/status`]: "finished",
      [`collares/${collarId}/sessions/${sessionId}/endedAt`]: nowMs,
    };

    const currentSnap = await db.ref(`collares/${collarId}/current`).get();
    if (currentSnap.exists() && String(currentSnap.val()?.sessionId || "") === sessionId) {
      updates[`collares/${collarId}/current`] = null;
    }

    await db.ref().update(updates);

    return res.json({
      ok: true,
      collarId,
      sessionId,
    });
  } catch (error) {
    console.error("Finish session error:", error);
    return res.status(500).json({
      ok: false,
      error: error.message || "internal error",
    });
  }
});

app.post("/ttnUplink", async (req, res) => {
  try {
    if (webhookToken) {
      const authHeader = req.get("Authorization") || "";
      const expected = `Bearer ${webhookToken}`;
      if (authHeader !== expected) {
        return res.status(401).json({ ok: false, error: "unauthorized" });
      }
    }

    const payload = req.body || {};
    const deviceId = payload?.end_device_ids?.device_id;
    const decoded = payload?.uplink_message?.decoded_payload || payload?.decoded_payload || {};
    const lat = toNumber(decoded.lat);
    const lng = toNumber(decoded.lng);
    const batt = toInteger(decoded.batt);
    const acc = toInteger(decoded.acc);

    if (!deviceId) {
      return res.status(400).json({ ok: false, error: "missing device_id" });
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ ok: false, error: "missing or invalid lat/lng" });
    }

    const collarId = await resolveCollarId(deviceId);
    if (!collarId) {
      return res.status(404).json({ ok: false, error: "device not mapped to collar", deviceId });
    }

    const current = await getCurrentSession(collarId);
    if (!current?.sessionId) {
      return res.status(202).json({
        ok: true,
        skipped: true,
        reason: "no active session",
        deviceId,
        collarId,
      });
    }

    const sessionId = String(current.sessionId);
    const ts = extractTimestamp(payload);
    const currentTs = toInteger(current.ts);
    if (Number.isFinite(currentTs) && ts < currentTs) {
      return res.status(202).json({
        ok: true,
        skipped: true,
        reason: "stale uplink before current session",
        deviceId,
        collarId,
        sessionId,
        pointTs: ts,
        sessionStartedAt: currentTs,
      });
    }

    const point = {
      lat,
      lng,
      batt: Number.isFinite(batt) ? batt : -1,
      acc: Number.isFinite(acc) ? acc : -1,
      ts,
      source: "ttn",
      deviceId,
      receivedAt: payload?.received_at || null,
    };

    await db.ref(`collares/${collarId}/sessions/${sessionId}/points/${ts}`).set(point);

    return res.json({
      ok: true,
      collarId,
      sessionId,
      ts,
      point,
    });
  } catch (error) {
    console.error("TTN webhook error:", error);
    return res.status(500).json({
      ok: false,
      error: error.message || "internal error",
    });
  }
});

app.listen(port, () => {
  console.log(`TTN webhook escuchando en http://localhost:${port}`);
});

async function resolveCollarId(deviceId) {
  const snap = await db.ref(`devices/${deviceId}`).get();
  if (!snap.exists()) {
    return null;
  }

  const value = snap.val();
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (value && typeof value === "object" && typeof value.collarId === "string" && value.collarId.trim()) {
    return value.collarId.trim();
  }

  return null;
}

async function getCurrentSession(collarId) {
  const currentSnap = await db.ref(`collares/${collarId}/current`).get();
  if (currentSnap.exists()) {
    return currentSnap.val();
  }

  if (!allowLegacySessionCurrent) {
    return null;
  }

  const legacySnap = await db.ref(`collares/${collarId}/sessions/current`).get();
  if (legacySnap.exists()) {
    return legacySnap.val();
  }

  return null;
}

function extractTimestamp(payload) {
  const receivedAt = payload?.received_at;
  if (receivedAt) {
    const millis = Date.parse(receivedAt);
    if (Number.isFinite(millis)) {
      return millis;
    }
  }

  const now = Date.now();
  return now;
}

function toNumber(value) {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  return NaN;
}

function toInteger(value) {
  const parsed = toNumber(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : NaN;
}

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function loadServiceAccount() {
  if (serviceAccountJson && serviceAccountJson.trim()) {
    try {
      return JSON.parse(serviceAccountJson);
    } catch (error) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT_JSON no es un JSON valido: ${error.message}`);
    }
  }

  if (!serviceAccountPath) {
    throw new Error("Falta FIREBASE_SERVICE_ACCOUNT_PATH o FIREBASE_SERVICE_ACCOUNT_JSON");
  }

  const resolvedServiceAccountPath = path.resolve(__dirname, serviceAccountPath);
  if (!fs.existsSync(resolvedServiceAccountPath)) {
    throw new Error(`No existe el service account en: ${resolvedServiceAccountPath}`);
  }

  return require(resolvedServiceAccountPath);
}
