import express from "express";
import dotenv from "dotenv";
import path from "path";
import os from "os";
import fs from "fs";
import { fileURLToPath } from "url";
import dns from "dns/promises";
import net from "net";
import { GoogleGenAI } from "@google/genai";
import { createServer as createViteServer } from "vite";
import WebSocket from "ws";
import { randomBytes } from "crypto";
import { generateSecMsGecToken, TRUSTED_CLIENT_TOKEN, CHROMIUM_FULL_VERSION } from "node-edge-tts/dist/drm.js";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "50mb" }));

// Shared default GoogleGenAI client
const defaultAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || "",
});

const VALID_GEMINI_VOICES = ["Kore", "Puck", "Fenrir", "Charon", "Zephyr"] as const;

export const EDGE_VOICES = [
  { id: "en-US-AriaNeural", name: "Aria (US Neural - Expressive)", lang: "en-US" },
  { id: "en-US-GuyNeural", name: "Guy (US Neural - Professional)", lang: "en-US" },
  { id: "en-US-JennyNeural", name: "Jenny (US Neural - Warm & Friendly)", lang: "en-US" },
  { id: "en-GB-SoniaNeural", name: "Sonia (UK Neural - Sophisticated)", lang: "en-GB" },
  { id: "en-GB-RyanNeural", name: "Ryan (UK Neural - Clear)", lang: "en-GB" },
  { id: "en-AU-NatashaNeural", name: "Natasha (AU Neural - Bright)", lang: "en-AU" },
  { id: "en-CA-ClaraNeural", name: "Clara (CA Neural - Smooth)", lang: "en-CA" },
];

/**
 * Direct in-memory streaming synthesizer for EdgeTTS.
 * - Zero disk I/O, zero temp files, zero file-system race conditions
 * - Complete SSML XML escaping to prevent synthesis syntax errors
 * - Fast timeout (7s) and immediate socket cleanup on finish or client abort
 */
async function synthesizeEdgeDirect(
  text: string,
  voice: string = "en-US-AriaNeural",
  timeoutMs: number = 7000,
  abortSignal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let finished = false;
    let settled = false;
    let ws: WebSocket | null = null;
    let timeoutId: NodeJS.Timeout | null = null;
    const chunks: Buffer[] = [];

    const onAbort = () => {
      cleanup();
      safeReject(new Error("EdgeTTS request aborted by client"));
    };

    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener("abort", onAbort);
      }
      if (ws) {
        try {
          // Attach no-op error listener to swallow any errors during socket destruction
          ws.on("error", () => {});
          if (ws.readyState === WebSocket.OPEN) {
            ws.close();
          } else {
            ws.terminate();
          }
        } catch {}
        ws = null;
      }
    };

    const safeResolve = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };

    const safeReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    if (abortSignal?.aborted) {
      return safeReject(new Error("EdgeTTS request aborted by client"));
    }

    if (abortSignal) {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    timeoutId = setTimeout(() => {
      cleanup();
      safeReject(new Error("EdgeTTS WebSocket timeout"));
    }, timeoutMs);

    try {
      const cleanVoice = (voice || "en-US-AriaNeural").replace(/[^a-zA-Z0-9-]/g, "");
      const url = `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${generateSecMsGecToken()}&Sec-MS-GEC-Version=1-${CHROMIUM_FULL_VERSION}`;
      ws = new WebSocket(url, {
        origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        headers: {
          Pragma: "no-cache",
          "Cache-Control": "no-cache",
          "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_FULL_VERSION.split(".")[0]}.0.0.0 Safari/537.36 Edg/${CHROMIUM_FULL_VERSION.split(".")[0]}.0.0.0`,
          "Accept-Encoding": "gzip, deflate, br, zstd",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      ws.on("open", () => {
        if (finished || !ws) return;
        ws.send(
          `Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`
        );

        const reqId = randomBytes(16).toString("hex");
        const cleanXmlText = text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&apos;");
        const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="en-US"><voice name="${cleanVoice || "en-US-AriaNeural"}"><prosody rate="0%" pitch="0%" volume="0%">${cleanXmlText}</prosody></voice></speak>`;
        ws.send(
          `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`
        );
      });

      ws.on("message", (data: any, isBinary: boolean) => {
        if (finished) return;
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          const sep = Buffer.from("Path:audio\r\n");
          const idx = buf.indexOf(sep);
          if (idx !== -1) {
            chunks.push(buf.subarray(idx + sep.length));
          }
        } else {
          const str = data.toString();
          if (str.includes("Path:turn.end")) {
            const resultBuffer = Buffer.concat(chunks);
            cleanup();
            if (resultBuffer.length > 0) {
              safeResolve(resultBuffer);
            } else {
              safeReject(new Error("EdgeTTS returned empty audio stream"));
            }
          }
        }
      });

      ws.on("error", (err: any) => {
        cleanup();
        safeReject(err);
      });

      ws.on("close", () => {
        if (!finished) {
          const resultBuffer = Buffer.concat(chunks);
          cleanup();
          if (resultBuffer.length > 0) {
            safeResolve(resultBuffer);
          } else {
            safeReject(new Error("EdgeTTS connection closed prematurely"));
          }
        }
      });
    } catch (err) {
      cleanup();
      safeReject(err);
    }
  });
}

// Server-side in-memory audio cache to eliminate latency on replays and duplicate requests
const serverAudioCache = new Map<string, { audioBase64: string; mimeType: string }>();

function getCachedAudio(key: string) {
  return serverAudioCache.get(key) || null;
}

function setCachedAudio(key: string, audioBase64: string, mimeType: string) {
  if (serverAudioCache.size > 800) {
    const firstKey = serverAudioCache.keys().next().value;
    if (firstKey) serverAudioCache.delete(firstKey);
  }
  serverAudioCache.set(key, { audioBase64, mimeType });
}

// Health / status endpoint
app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    geminiVoices: VALID_GEMINI_VOICES,
    edgeVoices: EDGE_VOICES,
  });
});

// Endpoint: Generate Speech via Gemini 3.8 Flash Lite TTS with automatic EdgeTTS seamless fallback
app.post("/api/tts/gemini", async (req, res) => {
  const { text, voice } = req.body;
  if (!text || typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "Text is required for TTS generation." });
  }

  const customKey = (req.headers["x-gemini-key"] as string) || "";
  const activeKey = customKey.trim() || process.env.GEMINI_API_KEY;
  const selectedVoice = VALID_GEMINI_VOICES.includes(voice) ? voice : "Kore";
  const cleanText = text.trim().slice(0, 3000);

  const cacheKey = `gemini:${selectedVoice}:${cleanText}`;
  const cached = getCachedAudio(cacheKey);
  if (cached) {
    return res.json({
      audioBase64: cached.audioBase64,
      mimeType: cached.mimeType,
      voice: selectedVoice,
    });
  }

  // If Gemini API key is available, try Gemini first
  if (activeKey) {
    try {
      const aiClient = customKey.trim()
        ? new GoogleGenAI({ apiKey: customKey.trim() })
        : defaultAi;

      const response = await aiClient.models.generateContent({
        model: "gemini-3.8-flash-lite-tts",
        contents: [
          {
            role: "user",
            parts: [{ text: cleanText }],
          },
        ],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: selectedVoice },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) {
        setCachedAudio(cacheKey, base64Audio, "audio/wav");
        return res.json({
          audioBase64: base64Audio,
          mimeType: "audio/wav",
          voice: selectedVoice,
        });
      }
    } catch (geminiError: any) {
      console.warn("Gemini TTS quota or network error, falling back seamlessly to EdgeTTS:", geminiError?.message || geminiError);
    }
  }

  // Automatic high-speed fallback to EdgeTTS so the user NEVER experiences long loading or failure
  try {
    const edgeBuffer = await synthesizeEdgeDirect(cleanText, "en-US-AriaNeural", 6000);
    const base64 = edgeBuffer.toString("base64");
    setCachedAudio(cacheKey, base64, "audio/mp3");
    return res.json({
      audioBase64: base64,
      mimeType: "audio/mp3",
      voice: "Aria (Fallback)",
      isFallback: true,
    });
  } catch (fbErr: any) {
    console.error("Both Gemini and EdgeTTS fallback failed:", fbErr);
    return res.status(500).json({
      error: "Unable to generate speech. Please check your internet connection or switch to Offline Speech.",
    });
  }
});

// Endpoint: Generate Speech via EdgeTTS (Ultra-fast, in-memory, 100% free neural voices)
app.post("/api/tts/edge", async (req, res) => {
  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished && !res.writableEnded) {
      abortController.abort();
    }
  });

  const selectedVoice = (req.body.voice as string) || "en-US-AriaNeural";
  try {
    const { text } = req.body;
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for EdgeTTS." });
    }

    const cleanText = text.trim().slice(0, 3000);

    const cacheKey = `edge:${selectedVoice}:${cleanText}`;
    const cached = getCachedAudio(cacheKey);
    if (cached) {
      return res.json({
        audioBase64: cached.audioBase64,
        mimeType: cached.mimeType,
        voice: selectedVoice,
      });
    }

    const audioBuffer = await synthesizeEdgeDirect(cleanText, selectedVoice, 7000, abortController.signal);

    if (res.writableEnded) return;

    const base64Audio = audioBuffer.toString("base64");
    setCachedAudio(cacheKey, base64Audio, "audio/mp3");

    return res.json({
      audioBase64: base64Audio,
      mimeType: "audio/mp3",
      voice: selectedVoice,
    });
  } catch (error: any) {
    if (res.writableEnded) return;

    const cleanText = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 3000) : "";

    // Retry once with default Aria neural voice if another voice failed
    if (cleanText && selectedVoice !== "en-US-AriaNeural") {
      try {
        const audioBuffer = await synthesizeEdgeDirect(cleanText, "en-US-AriaNeural", 6000, abortController.signal);
        if (!res.writableEnded) {
          const base64Audio = audioBuffer.toString("base64");
          return res.json({
            audioBase64: base64Audio,
            mimeType: "audio/mp3",
            voice: "en-US-AriaNeural",
          });
        }
      } catch {
        // ignore retry error
      }
    }

    // High-speed fallback to Gemini neural TTS if Edge service is unreachable and key is configured
    if (cleanText && Boolean(process.env.GEMINI_API_KEY?.trim())) {
      try {
        const geminiVoiceMap: Record<string, string> = {
          "en-US-AriaNeural": "Kore",
          "en-US-GuyNeural": "Fenrir",
          "en-US-JennyNeural": "Zephyr",
          "en-GB-SoniaNeural": "Charon",
          "en-GB-RyanNeural": "Puck",
        };
        const fallbackVoice = geminiVoiceMap[selectedVoice] || "Kore";
        const aiResponse = await defaultAi.models.generateContent({
          model: "gemini-3.8-flash-lite-tts",
          contents: [{ role: "user", parts: [{ text: cleanText }] }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: fallbackVoice } },
            },
          },
        });
        const part = aiResponse.candidates?.[0]?.content?.parts?.[0];
        const base64Audio = part?.inlineData?.data;
        if (base64Audio && !res.writableEnded) {
          return res.json({
            audioBase64: base64Audio,
            mimeType: part?.inlineData?.mimeType || "audio/wav",
            voice: selectedVoice,
          });
        }
      } catch {
        // ignore fallback error
      }
    }

    if (!res.writableEnded) {
      return res.status(500).json({
        error: error?.message || "Failed to generate speech with EdgeTTS.",
      });
    }
  }
});

// Endpoint: Generate Speech via OpenAI TTS (Using user's own OpenAI API key)
app.post("/api/tts/openai", async (req, res) => {
  try {
    const userKey = (req.headers["x-openai-key"] as string) || req.body?.apiKey;
    const { text, voice = "alloy", speed = 1.0 } = req.body || {};

    if (!userKey || typeof userKey !== "string" || !userKey.trim()) {
      return res.status(401).json({
        error: "An OpenAI API key is required to use OpenAI voices. Add your key in Voice Settings.",
      });
    }

    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for OpenAI TTS." });
    }

    const numericSpeed = typeof speed === "number" && Number.isFinite(speed) ? speed : 1.0;

    const response = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userKey.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        input: text.trim().slice(0, 3000),
        voice: typeof voice === "string" && voice.trim() ? voice.trim() : "alloy",
        speed: Math.max(0.25, Math.min(numericSpeed, 4.0)),
      }),
      signal: AbortSignal.timeout(20000),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      return res.status(response.status).json({
        error: errData.error?.message || `OpenAI TTS error (HTTP ${response.status})`,
      });
    }

    const arrayBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(arrayBuffer).toString("base64");

    return res.json({
      audioBase64: base64Audio,
      mimeType: "audio/mp3",
      voice,
    });
  } catch (error: any) {
    console.error("OpenAI TTS Error:", error);
    return res.status(500).json({ error: error?.message || "Failed to generate OpenAI TTS speech." });
  }
});

// Endpoint: Generate Speech via ElevenLabs TTS (Using user's own ElevenLabs API key)
app.post("/api/tts/elevenlabs", async (req, res) => {
  try {
    const userKey = (req.headers["x-elevenlabs-key"] as string) || req.body?.apiKey;
    const { text, voiceId = "21m00Tcm4TlvDq8ikWAM" } = req.body || {};

    if (!userKey || typeof userKey !== "string" || !userKey.trim()) {
      return res.status(401).json({
        error: "An ElevenLabs API key is required to use ElevenLabs voices. Add your key in Voice Settings.",
      });
    }

    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for ElevenLabs TTS." });
    }

    const cleanVoiceId = typeof voiceId === "string" ? voiceId.trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanVoiceId)) {
      return res.status(400).json({ error: "Invalid ElevenLabs voice ID format." });
    }

    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cleanVoiceId)}`, {
      method: "POST",
      headers: {
        "xi-api-key": userKey.trim(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: text.trim().slice(0, 3000),
        model_id: "eleven_monolingual_v1",
      }),
      signal: AbortSignal.timeout(20000),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      return res.status(response.status).json({
        error: errData.detail?.message || `ElevenLabs TTS error (HTTP ${response.status})`,
      });
    }

    const arrayBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(arrayBuffer).toString("base64");

    return res.json({
      audioBase64: base64Audio,
      mimeType: "audio/mp3",
      voice: cleanVoiceId,
    });
  } catch (error: any) {
    console.error("ElevenLabs TTS Error:", error);
    return res.status(500).json({ error: error?.message || "Failed to generate ElevenLabs TTS speech." });
  }
});

// Helper: Fully decode HTML entities (decimal, hex, named, double-encoded) and normalize quotes
function decodeHtmlAndNormalizeQuotes(text: string): string {
  if (!text) return "";
  let s = text;

  // 1. Resolve double-encoded entities: e.g. &amp;#8220; -> &#8220;
  s = s.replace(/&amp;(#[0-9a-zA-Z]+;?|[a-zA-Z]+;?)/gi, "&$1");

  // 2. Specific quotation and apostrophe entities (curly & straight, decimal, hex, named)
  s = s
    .replace(/&(?:#\s*8220|#\s*147|#x201c|ldquo);?/gi, "“")
    .replace(/&(?:#\s*8221|#\s*148|#x201d|rdquo);?/gi, "”")
    .replace(/&(?:#\s*8216|#\s*145|#x2018|lsquo);?/gi, "‘")
    .replace(/&(?:#\s*8217|#\s*146|#x2019|rsquo);?/gi, "’")
    .replace(/&(?:#\s*34|#x22|quot);?/gi, '"')
    .replace(/&(?:#\s*39|#x27|apos);?/gi, "'")
    .replace(/&(?:#\s*171|#xab|laquo);?/gi, "«")
    .replace(/&(?:#\s*187|#xbb|raquo);?/gi, "»")
    .replace(/&(?:#\s*8218|#x201a|sbquo);?/gi, "‚")
    .replace(/&(?:#\s*8222|#x201e|bdquo);?/gi, "„");

  // 3. Catch orphaned numeric entity codes where &# was stripped
  // e.g. "8220;Hello" or "8221;" or "8217;"
  s = s
    .replace(/(?:^|\b|\s)8220;/g, " “")
    .replace(/8220;/g, "“")
    .replace(/8221;?/g, "”")
    .replace(/8216;/g, "‘")
    .replace(/8217;?/g, "’");

  // 4. Other typographical symbols
  s = s
    .replace(/&(?:#\s*8212|#x2014|mdash);?/gi, "—")
    .replace(/&(?:#\s*8211|#x2013|ndash);?/gi, "–")
    .replace(/&(?:#\s*8230|#x2026|hellip);?/gi, "…")
    .replace(/&(?:#\s*160|#xa0|nbsp);?/gi, " ")
    .replace(/&(?:#\s*60|#x3c|lt);?/gi, "<")
    .replace(/&(?:#\s*62|#x3e|gt);?/gi, ">")
    .replace(/&(?:#\s*38|#x26|amp);?/gi, "&");

  // 5. General decimal entities
  s = s.replace(/&#\s*(\d+);?/g, (_, codeStr) => {
    try {
      const code = parseInt(codeStr, 10);
      return code >= 32 && code !== 127 ? String.fromCodePoint(code) : "";
    } catch {
      return "";
    }
  });

  // 6. General hex entities
  s = s.replace(/&#x\s*([0-9a-fA-F]+);?/g, (_, hexStr) => {
    try {
      const code = parseInt(hexStr, 16);
      return code >= 32 && code !== 127 ? String.fromCodePoint(code) : "";
    } catch {
      return "";
    }
  });

  return s;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv4(clean)) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fe80:") || clean.startsWith("fec0:")) return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("ff")) return true;
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice(7);
      if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
    }
    return false;
  }
  return true;
}

async function validateExternalHttpUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(normalized);

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS URLs are supported.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URLs containing embedded credentials are not supported.");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error("Cannot fetch internal or local network addresses.");
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Cannot fetch private or loopback network addresses.");
    }
    return parsed;
  }

  let resolved: { address: string }[];
  try {
    resolved = await dns.lookup(host, { all: true });
  } catch {
    throw new Error("Could not resolve host address.");
  }

  if (!resolved || resolved.length === 0) {
    throw new Error("Could not resolve host address.");
  }

  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error("Target host resolves to a restricted network address.");
    }
  }

  return parsed;
}

async function fetchExternalWithSafeRedirects(
  initialUrl: URL,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<{ response: globalThis.Response; finalUrl: URL }> {
  let currentUrl = initialUrl;
  const maxRedirects = 5;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetch(currentUrl.toString(), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Invalid redirect response (HTTP ${response.status}).`);
      }
      if (hop === maxRedirects) {
        throw new Error("Too many redirects while fetching URL.");
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await validateExternalHttpUrl(nextUrl.toString());
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error("Too many redirects while fetching URL.");
}

async function readResponseBufferWithLimit(response: globalThis.Response, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Remote file exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))}MB.`);
    }
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Remote file exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))}MB.`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Remote file exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))}MB.`);
      }
      chunks.push(Buffer.from(value));
    }
  }

  return Buffer.concat(chunks, totalBytes);
}

const MAX_PROXY_FILE_BYTES = 50 * 1024 * 1024;
const MAX_WEBPAGE_HTML_BYTES = 10 * 1024 * 1024;

// Endpoint: Proxy binary files (PDF, ePub) with streaming and size guard
app.get("/api/proxy-file", async (req, res) => {
  try {
    const targetUrl = req.query.url;
    if (!targetUrl || typeof targetUrl !== "string") {
      return res.status(400).send("A valid URL parameter is required.");
    }

    let validatedUrl: URL;
    try {
      validatedUrl = await validateExternalHttpUrl(targetUrl);
    } catch (err: any) {
      return res.status(400).send(err.message || "Invalid or unsupported URL.");
    }

    const { response: fileRes } = await fetchExternalWithSafeRedirects(
      validatedUrl,
      {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 VoxRead/1.0",
        Accept: "*/*",
      },
      60000
    );

    if (!fileRes.ok) {
      return res.status(fileRes.status).send(`Failed to fetch file: ${fileRes.statusText}`);
    }

    const buffer = await readResponseBufferWithLimit(fileRes, MAX_PROXY_FILE_BYTES);
    const contentType = fileRes.headers.get("content-type") || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(buffer);
  } catch (err: any) {
    console.error("Proxy file error:", err);
    return res.status(500).send(err.message || "Failed to proxy file.");
  }
});

// Endpoint: Extract article content from a webpage URL or download PDF/ePub files
app.post("/api/extract-webpage", async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || typeof url !== "string" || !url.trim()) {
      return res.status(400).json({ error: "A valid URL is required." });
    }

    let validatedUrl: URL;
    try {
      validatedUrl = await validateExternalHttpUrl(url);
    } catch (err: any) {
      return res.status(400).json({ error: err.message || "Invalid or unsupported URL." });
    }

    const { response, finalUrl: parsedUrl } = await fetchExternalWithSafeRedirects(
      validatedUrl,
      {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 VoxRead/1.0",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,application/epub+zip,*/*;q=0.8",
      },
      35000
    );

    if (!response.ok) {
      return res.status(response.status).json({
        error: `Failed to fetch webpage: HTTP ${response.status} ${response.statusText}`,
      });
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const pathnameLower = parsedUrl.pathname.toLowerCase();
    const isPdf =
      pathnameLower.endsWith(".pdf") ||
      contentType.includes("application/pdf") ||
      contentType.includes("application/x-pdf");
    const isEpub =
      pathnameLower.endsWith(".epub") ||
      contentType.includes("application/epub") ||
      contentType.includes("application/epub+zip");

    // Handle direct PDF or ePub file links
    if (isPdf || isEpub) {
      let fileName = "";
      const disposition = response.headers.get("content-disposition");
      if (disposition) {
        const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
        if (match?.[1]) {
          try {
            fileName = path.basename(decodeURIComponent(match[1]));
          } catch {
            fileName = path.basename(match[1]);
          }
        }
      }
      if (!fileName) {
        const segments = parsedUrl.pathname.split("/").filter(Boolean);
        const rawSegment = segments.pop() || (isPdf ? "document.pdf" : "book.epub");
        try {
          fileName = path.basename(decodeURIComponent(rawSegment));
        } catch {
          fileName = path.basename(rawSegment);
        }
      }
      fileName = fileName.replace(/[\x00-\x1f\x7f]/g, "").trim() || (isPdf ? "document.pdf" : "book.epub");
      if (!fileName.toLowerCase().endsWith(isPdf ? ".pdf" : ".epub")) {
        fileName += isPdf ? ".pdf" : ".epub";
      }

      const buffer = await readResponseBufferWithLimit(response, MAX_PROXY_FILE_BYTES);
      const proxyDownloadUrl = `/api/proxy-file?url=${encodeURIComponent(parsedUrl.toString())}`;

      let base64: string | undefined = undefined;
      // Include base64 directly for files under 25MB for single-roundtrip parsing
      if (buffer.length < 25 * 1024 * 1024) {
        base64 = buffer.toString("base64");
      }

      return res.json({
        isBinaryFile: true,
        fileType: isPdf ? "pdf" : "epub",
        fileName,
        url: parsedUrl.toString(),
        domain: parsedUrl.hostname,
        base64,
        proxyDownloadUrl,
        sizeBytes: buffer.length,
        contentType: isPdf ? "application/pdf" : "application/epub+zip",
      });
    }

    const htmlBuffer = await readResponseBufferWithLimit(response, MAX_WEBPAGE_HTML_BYTES);
    const html = htmlBuffer.toString("utf-8");

    // Extract title
    let title = "";
    const ogTitleMatch = html.match(/<meta\s+property=["']og:title["']\s+content=["'](.*?)["']/i);
    const titleTagMatch = html.match(/<title[^>]*>(.*?)<\/title>/i);
    const h1Match = html.match(/<h1[^>]*>(.*?)<\/h1>/i);

    if (ogTitleMatch?.[1]) {
      title = ogTitleMatch[1];
    } else if (titleTagMatch?.[1]) {
      title = titleTagMatch[1];
    } else if (h1Match?.[1]) {
      title = h1Match[1].replace(/<[^>]+>/g, "").trim();
    } else {
      title = parsedUrl.hostname;
    }

    // Clean decode HTML entities & quotes in title
    title = decodeHtmlAndNormalizeQuotes(
      title
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    );

    // Extract documentation navigation (Next / Previous page buttons for docs or articles)
    let docNavigation: { next?: { title: string; url: string }; prev?: { title: string; url: string } } | undefined = undefined;

    const isDocUrl =
      /\/docs?(\/|$)/i.test(parsedUrl.pathname) ||
      /^docs?\./i.test(parsedUrl.hostname);

    const linkRegex = /<a\b([^>]*)>(.*?)<\/a>/gis;
    let linkMatch: RegExpExecArray | null;

    let foundNext: { title: string; url: string } | null = null;
    let foundPrev: { title: string; url: string } | null = null;
    const docLinks: { title: string; url: string }[] = [];

    while ((linkMatch = linkRegex.exec(html)) !== null) {
      const attrs = linkMatch[1];
      const rawLinkHtml = linkMatch[2];
      const hrefMatch = attrs.match(/href=["']([^"']+)["']/i);
      if (!hrefMatch || !hrefMatch[1] || hrefMatch[1].startsWith("#") || hrefMatch[1].startsWith("javascript:")) {
        continue;
      }

      const href = hrefMatch[1];
      let absLinkUrl: string;
      try {
        const resolvedLink = new URL(href, parsedUrl);
        if (resolvedLink.protocol !== "http:" && resolvedLink.protocol !== "https:") {
          continue;
        }
        absLinkUrl = resolvedLink.toString();
      } catch {
        continue;
      }

      // Ignore current page URL or anchor on same page
      if (absLinkUrl === parsedUrl.toString() || absLinkUrl.split("#")[0] === parsedUrl.toString().split("#")[0]) {
        continue;
      }

      const linkText = decodeHtmlAndNormalizeQuotes(
        rawLinkHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
      );
      const ariaLabelMatch = attrs.match(/aria-label=["']([^"']+)["']/i);
      const titleAttrMatch = attrs.match(/title=["']([^"']+)["']/i);
      const ariaLabel = ariaLabelMatch?.[1] ? decodeHtmlAndNormalizeQuotes(ariaLabelMatch[1]) : "";
      const titleAttr = titleAttrMatch?.[1] ? decodeHtmlAndNormalizeQuotes(titleAttrMatch[1]) : "";
      const fullLabel = `${linkText} ${ariaLabel} ${titleAttr}`.trim();

      const isRelNext = /\brel=["'][^"']*\bnext\b[^"']*["']/i.test(attrs);
      const isRelPrev = /\brel=["'][^"']*\bprev(ious)?\b[^"']*["']/i.test(attrs);
      const isClassNext = /\bclass=["'][^"']*(pagination-nav__link--next|next-page|btn-next|next-link|nav-next)[^"']*["']/i.test(attrs);
      const isClassPrev = /\bclass=["'][^"']*(pagination-nav__link--prev|prev-page|btn-prev|prev-link|nav-prev)[^"']*["']/i.test(attrs);

      const textIsNext =
        /^(next|next\s+page|next\s+chapter|next\s+topic|next\s+article)\b/i.test(fullLabel) ||
        /\b(next\s+page|next\s+topic|next\s+chapter)\b/i.test(fullLabel) ||
        /(\bnext\b.*?(?:→|»|>))/i.test(fullLabel);

      const textIsPrev =
        /^(previous|prev|previous\s+page|previous\s+chapter|previous\s+topic)\b/i.test(fullLabel) ||
        /\b(previous\s+page|prev\s+page)\b/i.test(fullLabel) ||
        /((?:←|«|<).*?\b(previous|prev)\b)/i.test(fullLabel);

      if ((isRelNext || isClassNext || textIsNext) && !foundNext) {
        let displayTitle = fullLabel
          .replace(/^(next\s*[:\-|»>→]\s*|next\s+page\s*[:\-|»>→]?\s*)/i, "")
          .replace(/[»>→]+$/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (!displayTitle || displayTitle.toLowerCase() === "next") {
          displayTitle = "Next Page";
        }
        foundNext = { title: displayTitle, url: absLinkUrl };
      }

      if ((isRelPrev || isClassPrev || textIsPrev) && !foundPrev) {
        let displayTitle = fullLabel
          .replace(/^(previous\s*[:\-|«<←]\s*|prev\s*[:\-|«<←]?\s*)/i, "")
          .replace(/^[«<←]+/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (!displayTitle || displayTitle.toLowerCase() === "previous" || displayTitle.toLowerCase() === "prev") {
          displayTitle = "Previous Page";
        }
        foundPrev = { title: displayTitle, url: absLinkUrl };
      }

      // Collect doc links for fallback
      if (isDocUrl && /\/docs?(\/|$)/i.test(absLinkUrl) && linkText.length > 3) {
        docLinks.push({ title: linkText, url: absLinkUrl });
      }
    }

    // Fallback for doc pages: if next link wasn't explicitly tagged, use the first subsequent doc link
    if (isDocUrl && !foundNext && docLinks.length > 0) {
      foundNext = { title: docLinks[0].title, url: docLinks[0].url };
    }

    if (foundNext || foundPrev) {
      docNavigation = {
        next: foundNext || undefined,
        prev: foundPrev || undefined,
      };
    }

    // Strip scripts, styles, svg, forms, navigation, footer, headers with linear lazy patterns
    let cleanHtml = html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
      .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, "")
      .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, "")
      .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, "")
      .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, "")
      .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, "");

    // Extract readable paragraphs and heading elements
    const blockRegex = /<(p|h1|h2|h3|h4|blockquote|li)[^>]*>(.*?)<\/\1>/gis;
    const blocks: string[] = [];
    let match: RegExpExecArray | null;

    const currentBaseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`.replace(/\/$/, "");

    while ((match = blockRegex.exec(cleanHtml)) !== null) {
      const tagName = match[1].toLowerCase();
      const isHeadingTag = /^h[1-4]$/.test(tagName);
      const headingLevel = isHeadingTag ? parseInt(tagName[1], 10) : 2;

      let hasInternalHeaderLink = false;
      let internalHeaderTitle = "";

      // Process <a> tags:
      // If mailto: -> discard hyperlink and parse as plain text email
      // If external -> preserve as markdown link [anchor](url)
      // If internal -> discard hyperlink! If it's a section anchor / header, make it a heading!
      const blockWithProcessedLinks = match[2].replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gis, (_, href, anchorHtml) => {
        try {
          // Check mailto: link -> parse as plain text e-mail address and discard hyperlink
          if (/^mailto:/i.test(href)) {
            let emailText = anchorHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
            emailText = emailText.replace(/^mailto:\s*/i, "").trim();
            if (!emailText) {
              emailText = href.replace(/^mailto:\s*/i, "").split("?")[0].trim();
            }
            return ` ${emailText} `;
          }

          const resolvedAbs = new URL(href, parsedUrl);
          if (resolvedAbs.protocol !== "http:" && resolvedAbs.protocol !== "https:") {
            return anchorHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          }
          const absUrl = resolvedAbs.toString();
          let cleanAnchor = anchorHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          // Remove anchor symbols like ¶, §, #
          cleanAnchor = cleanAnchor.replace(/[¶§#]/g, "").trim();

          const linkBase = absUrl.split("#")[0].replace(/\/$/, "");
          const isInternal = href.startsWith("#") || (absUrl.includes("#") && currentBaseUrl === linkBase);

          if (isInternal) {
            // Internal hyperlink: DISCARD HYPERLINK!
            if (!cleanAnchor) return "";
            hasInternalHeaderLink = true;
            internalHeaderTitle = cleanAnchor;
            return ` ${cleanAnchor} `;
          }

          if (!cleanAnchor) return "";
          if (cleanAnchor === absUrl || cleanAnchor === href) {
            return ` ${absUrl} `;
          }
          return ` [${cleanAnchor}](${absUrl}) `;
        } catch {
          return anchorHtml;
        }
      });

      const rawBlockText = blockWithProcessedLinks
        .replace(/<[^>]+>/g, " ")
        .replace(/&(?:para|sect);/gi, "")
        .replace(/[¶§\u00B6\u00A7\u2029\u2028\f]/g, "")
        .replace(/\bmailto:\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/gi, "$1")
        .replace(/\bmailto:\s*/gi, "")
        .replace(/\s+/g, " ")
        .trim();

      let text = decodeHtmlAndNormalizeQuotes(rawBlockText);

      // If this block is an HTML heading tag (<h1>-<h4>) OR is primarily an internal header link:
      // Turn it into a larger and bolder header (## Title) with NO hyperlink!
      if (isHeadingTag && text.length > 0) {
        const hashes = "#".repeat(Math.min(headingLevel, 3));
        text = `${hashes} ${text}`;
      } else if (hasInternalHeaderLink && internalHeaderTitle && (text === internalHeaderTitle || text.length <= internalHeaderTitle.length + 10)) {
        text = `## ${internalHeaderTitle}`;
      }

      if (text.length > 2 && !/cookie|privacy policy|terms of service|all rights reserved/i.test(text)) {
        blocks.push(text);
      }
    }

    let articleContent = blocks.join("\n\n");

    if (articleContent.length < 100) {
      const bodyText = decodeHtmlAndNormalizeQuotes(
        cleanHtml
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      );
      articleContent = bodyText.slice(0, 10000);
    }

    return res.json({
      title,
      domain: parsedUrl.hostname,
      url: parsedUrl.toString(),
      content: articleContent,
      excerpt: articleContent.slice(0, 240) + (articleContent.length > 240 ? "..." : ""),
      docNavigation,
    });
  } catch (error: any) {
    console.error("Webpage Extraction Error:", error);
    return res.status(500).json({
      error: error?.message || "Failed to extract article content from URL.",
    });
  }
});

// Setup Vite middleware or static file serving
const isProd = process.env.NODE_ENV === "production";

async function startServer() {
  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: "spa",
    });

    // Prevent Vite 8 client from attempting to open a vite-hmr WebSocket when HMR is disabled
    let cachedNoWsViteClient: string | null = null;
    app.get("/@vite/client", async (_req, res, next) => {
      try {
        if (!cachedNoWsViteClient) {
          const transformed = await vite.transformRequest("/@vite/client");
          if (transformed?.code) {
            cachedNoWsViteClient = transformed.code.replace(
              "const createWebSocketModuleRunnerTransport = (options) => {",
              "const createWebSocketModuleRunnerTransport = () => ({ connect: async () => {}, disconnect: async () => {}, send: () => {} }); const _unusedWsTransport = (options) => {"
            );
          }
        }
        if (cachedNoWsViteClient) {
          res.setHeader("Content-Type", "application/javascript");
          res.send(cachedNoWsViteClient);
          return;
        }
      } catch {
        // Fall back to default Vite middleware
      }
      next();
    });

    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, "dist")));
    app.get("*", (_req, res) => {
      res.sendFile(path.resolve(__dirname, "dist", "index.html"));
    });
  }

  const PORT = 3000;
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`VoxRead Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
