import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import admin from "firebase-admin";
import { readFileSync } from "fs";

dotenv.config();

// ============================================
// FIREBASE ADMIN INIT (menggunakan file service-account.json)
// ============================================
const serviceAccountPath = path.join(process.cwd(), "service-account.json");
let serviceAccount;
try {
  const fileContent = readFileSync(serviceAccountPath, "utf8");
  serviceAccount = JSON.parse(fileContent);
  console.log("Service account loaded successfully");
} catch (error) {
  console.error("Failed to read service-account.json:", error);
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.VITE_FIREBASE_DATABASE_URL,
});

const db = admin.database();

// ============================================
// GEMINI INIT
// ============================================
const geminiApiKey = process.env.GEMINI_API_KEY;
if (!geminiApiKey) {
  console.error("Missing GEMINI_API_KEY in .env");
  process.exit(1);
}
const ai = new GoogleGenAI({ apiKey: geminiApiKey });
console.log("Gemini Loaded: YES");

// ============================================
// HELPER FUNCTIONS
// ============================================
let autoAnalysisRunning = false;

async function getLatestSensorData() {
  const snapshot = await db.ref("sensor").once("value");
  return snapshot.exists() ? snapshot.val() : null;
}

async function getLatestPlantAge() {
  const snapshot = await db.ref("plant/age").once("value");
  return snapshot.exists() ? snapshot.val() : 0;
}

async function getLatestCameraImage() {
  const snapshot = await db.ref("camera/latest_image").once("value");
  return snapshot.exists() ? snapshot.val() : null;
}

// Fungsi panggil Gemini dengan retry logic untuk error 503/429
async function callGeminiAnalysis(sensorData: any, plantAge: number, imageData?: string) {
  const usiaTanaman = plantAge || 0;
  const tdsPpm = Math.round(sensorData.tds * 500); // konversi mS/cm ke ppm

  const prompt = `
ANDA ADALAH PAKAR HIDROPONIK SELADA PROFESIONAL.
SEMUA JAWABAN WAJIB MENGGUNAKAN BAHASA INDONESIA.
DILARANG KERAS MENGGUNAKAN BAHASA INGGRIS, BAHKAN SATU KATA PUN.

Jenis tanaman: Selada Hidroponik (Lactuca sativa)
Umur tanaman: ${usiaTanaman} hari

Kondisi ideal:
- pH: 5.5 - 6.5
- TDS: 700-1200 ppm
- Suhu Air: 18-24°C
- Suhu Udara: 20-28°C
- Kelembaban: 60-80%
- Cahaya: 3000-7000 lux

DATA SENSOR SAAT INI:
pH = ${sensorData.ph}
TDS = ${tdsPpm} ppm
Suhu Air = ${sensorData.suhu_air} °C
Suhu Udara = ${sensorData.suhu_udara} °C
Kelembaban = ${sensorData.kelembaban} %
Cahaya = ${sensorData.cahaya} lux

TUGAS:
1. Analisis kondisi tanaman (maksimal 3 kalimat, Bahasa Indonesia).
2. Analisis kesehatan (Sehat / Sedang / Kritis) dalam Bahasa Indonesia.
3. Beri skor kesehatan 0-100.
4. Prediksi sisa hari panen (angka).
5. Beri rekomendasi SINGKAT: MAKSIMAL 20 KATA dan MAKSIMAL 2 KALIMAT dalam Bahasa Indonesia.

ATURAN TAMBAHAN:
- Rekomendasi HARUS sangat pendek dan padat. Contoh: "Turunkan pH dengan larutan penurun pH. Tambah pencahayaan."
- Jangan pernah menulis dalam bahasa Inggris.
- Jangan beri nomor atau bullet points pada rekomendasi.

Kembalikan hanya JSON berikut, tanpa teks lain:
{
  "analysis": "",
  "health_analysis": "",
  "health_score": 0,
  "harvest_prediction": 0,
  "recommendation": ""
}
`;

  const MAX_RETRIES = 5;
  const INITIAL_DELAY_MS = 1000;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      let result;
      if (imageData && imageData.startsWith("data:image")) {
        const base64 = imageData.split(",")[1];
        result = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                { inlineData: { mimeType: "image/jpeg", data: base64 } }
              ]
            }
          ],
          config: { responseMimeType: "application/json" }
        });
      } else {
        result = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: prompt,
          config: { responseMimeType: "application/json" }
        });
      }

      const responseText = result.text;
      if (!responseText) throw new Error("Gemini returned empty response");

      const cleanedText = responseText.replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(cleanedText);

      let recommendation = parsed.recommendation || "Periksa kondisi tanaman.";
      if (recommendation.length > 150) {
        recommendation = recommendation.substring(0, 147) + "...";
      }

      return {
        analysis: parsed.analysis || "",
        health_analysis: parsed.health_analysis || "Sedang",
        health_score: Math.min(100, Math.max(0, Number(parsed.health_score) || 0)),
        harvest_prediction: Math.max(0, Number(parsed.harvest_prediction) || 0),
        recommendation,
        timestamp: Date.now()
      };
    } catch (error: any) {
      const isRetryable = error?.status === 503 || error?.status === 429 || error?.message?.includes("high demand") || error?.message?.includes("try again");
      if (isRetryable && attempt < MAX_RETRIES) {
        const delay = INITIAL_DELAY_MS * Math.pow(2, attempt - 1);
        console.log(`⚠️ Gemini error (${error?.status || error?.message}), retry ${attempt}/${MAX_RETRIES} in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      throw error;
    }
  }
  throw new Error("Gemini analysis failed after retries");
}

// Auto analysis setiap 30 menit
async function runAutoAnalysis() {
  if (autoAnalysisRunning) return;
  autoAnalysisRunning = true;
  try {
    console.log("Running auto analysis...");
    const sensorData = await getLatestSensorData();
    const plantAge = await getLatestPlantAge();
    const imageData = await getLatestCameraImage();
    if (!sensorData) {
      console.log("No sensor data, skip auto analysis.");
      return;
    }
    const result = await callGeminiAnalysis(sensorData, plantAge, imageData || undefined);
    await db.ref("ai").set(result);
    await db.ref(`history/${Date.now()}`).set({ ...result, sensorData, plantAge });
    console.log("Auto analysis completed and saved.");
  } catch (error) {
    console.error("Auto analysis error:", error);
  } finally {
    autoAnalysisRunning = false;
  }
}

// Dynamic harvest remaining (berkurang setiap hari)
async function getDynamicHarvestRemaining() {
  const snapshot = await db.ref("ai").once("value");
  if (!snapshot.exists()) return 0;
  const data = snapshot.val();
  const original = data.harvest_prediction || 0;
  const timestamp = data.timestamp || Date.now();
  const daysPassed = Math.floor((Date.now() - timestamp) / (1000 * 60 * 60 * 24));
  return Math.max(0, original - daysPassed);
}

// ============================================
// EXPRESS SERVER
// ============================================
async function startServer() {
  const app = express();
  const PORT = 3000;
  app.use(express.json({ limit: "20mb" }));

  // Endpoint manual analysis
  app.post("/api/analyze", async (req, res) => {
    try {
      const { imageData, sensorData, plantAge } = req.body;
      if (!sensorData || typeof sensorData.ph !== "number") {
        throw new Error("Data sensor tidak lengkap");
      }
      const result = await callGeminiAnalysis(sensorData, plantAge || 0, imageData);
      await db.ref("ai").set(result);
      await db.ref(`history/${Date.now()}`).set({ ...result, sensorData, plantAge });
      res.json(result);
    } catch (error) {
      console.error("AI Analysis Error:", error);
      res.status(500).json({
        analysis: "Gagal menganalisis tanaman",
        health_analysis: "Tidak diketahui",
        health_score: 0,
        harvest_prediction: 0,
        recommendation: "Coba lagi nanti",
        timestamp: Date.now()
      });
    }
  });

  // Endpoint dynamic harvest remaining
  app.get("/api/harvest-remaining", async (_, res) => {
    const remaining = await getDynamicHarvestRemaining();
    res.json({ harvest_remaining: remaining });
  });

  // Endpoint health history
  app.get("/api/health-history", async (req, res) => {
    const limit = parseInt(req.query.limit as string) || 20;
    const snapshot = await db.ref("history").once("value");
    if (!snapshot.exists()) return res.json([]);
    const history: any[] = [];
    snapshot.forEach((child) => {
      if (child.key !== "init") {
        history.push({ id: child.key, ...child.val() });
      }
    });
    history.sort((a, b) => b.timestamp - a.timestamp);
    res.json(history.slice(0, limit));
  });

  // Endpoint untuk update relay
  app.post("/api/update-relay", async (req, res) => {
    try {
      await db.ref("relay").update(req.body);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  // Endpoint untuk update automode
  app.post("/api/update-automode", async (req, res) => {
    try {
      await db.ref("automode").update(req.body);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  // Test endpoint Gemini
  app.get("/api/test", async (_, res) => {
    try {
      const result = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: "Katakan 'HydroGuard siap membantu' dalam Bahasa Indonesia."
      });
      res.json({ success: true, response: result.text ?? "" });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  // Vite middleware (development)
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  // Scheduler auto analysis setiap 30 menit
  setInterval(() => runAutoAnalysis(), 30 * 60 * 1000);
  setTimeout(() => runAutoAnalysis(), 5000);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`HydroGuard Server running at http://localhost:${PORT}`);
    console.log("Auto analysis every 30 minutes (with retry)");
  });
}

startServer();