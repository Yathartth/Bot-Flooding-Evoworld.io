#!/usr/bin/env node
// player count feed for evoworld servers. logs changes to feed.csv
// npm i ws, then: node count.mjs [--debug]

import WebSocket from "ws";
import { appendFileSync } from "node:fs";

const URL = process.env.EVO_URL || "wss://148-113-47-158.evoworld.io/";
const DEBUG = process.argv.includes("--debug");
const CSV = "feed.csv";

// tweak this after you've seen a real frame with --debug
// return a number (player count) or null if this frame isn't one
function parseCount(data, isBinary) {
  if (!isBinary) {
    try {
      const j = JSON.parse(data.toString());
      for (const k of ["players", "playerCount", "count", "online", "numPlayers"]) {
        if (typeof j[k] === "number") return j[k];
      }
    } catch {}
  }
  // binary protocol - fill in once you know the format, e.g.
  // if (data[0] === 0x??) return data.readUInt16LE(1);
  return null;
}

let last = null;
let delay = 1000;

function log(count) {
  const ts = new Date().toISOString();
  console.log(`${ts}  players: ${count}`);
  appendFileSync(CSV, `${ts},${count}\n`);
}

function connect() {
  const ws = new WebSocket(URL);
  ws.binaryType = "nodebuffer";

  ws.on("open", () => {
    delay = 1000;
    console.error(`connected to ${URL}`);
    // server might stay silent until we send something. if --debug shows
    // nothing, mirror whatever the browser sends on ws on evoworld.io
  });

  ws.on("message", (data, isBinary) => {
    if (DEBUG) {
      const preview = isBinary
        ? `[bin ${data.length}B] ${data.subarray(0, 48).toString("hex")}`
        : `[txt] ${data.toString().slice(0, 200)}`;
      console.error(preview);
    }
    const c = parseCount(data, isBinary);
    if (c !== null && c !== last) {
      last = c;
      log(c);
    }
  });

  ws.on("close", (code) => {
    console.error(`closed (${code}), retrying in ${delay}ms`);
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30000);
  });

  ws.on("error", (e) => console.error("error:", e.message));
}

connect();