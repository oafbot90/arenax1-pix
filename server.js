// ===============================
// 🎮 ARENAX1 PIX SERVER
// ===============================

const express = require("express");
const axios = require("axios");
const QRCode = require("qrcode");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");
const path = require("path");
const cors = require("cors");

// ===============================
// ⚙️ CONFIGURAÇÕES
// ===============================
const CONFIG = JSON.parse(fs.readFileSync("config.json"));
const ACCESS_TOKEN = CONFIG.access_token || process.env.MP_ACCESS_TOKEN;
const BASE_URL = "https://api.mercadopago.com";
const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json());
app.use(cors({ origin: "*" }));

// Cria diretório para QR Codes se não existir
const UPLOADS_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR);
}

// Mapa para armazenar pagamentos temporariamente
const paymentMap = new Map();

// Geradores de ID e Código
const generatePaymentId = () => uuidv4();
const generateOrderCode = () => {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `MATCH-${timestamp.slice(-4)}${random}`;
};

// Função para salvar o pagamento em memória
const savePaymentDetails = (paymentId, details) => {
  paymentMap.set(paymentId, {
    ...details,
    createdAt: new Date().toISOString(),
    status: details.status || "pending",
  });
};

// ===============================
// 💳 CRIAR PAGAMENTO PIX (TORNEIO)
// ===============================
app.post("/create-pix-payment", async (req, res) => {
  const { player_id, player_name, player_email, tournament_id, amount } = req.body;

  console.log("🎮 Recebendo pagamento PIX da ArenaX1:", req.body);

  if (!player_id || !tournament_id || !amount) {
    return res.status(400).json({
      error: "Parâmetros faltando. É necessário enviar player_id, tournament_id e amount.",
    });
  }

  try {
    const paymentCode = generateOrderCode();
    const paymentId = generatePaymentId();

    const payload = {
      transaction_amount: parseFloat(amount),
      description: `ArenaX1 - Torneio ${tournament_id}`,
      payment_method_id: "pix",
      payer: {
        email: player_email || `${player_id}@arenax1.local`,
        first_name: player_name || "Jogador",
        identification: { type: "CPF", number: "00000000000" },
      },
      metadata: {
        player_id,
        tournament_id,
        payment_code: paymentCode,
      },
    };

    const headers = {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": uuidv4(),
    };

    const response = await axios.post(`${BASE_URL}/v1/payments`, payload, { headers });
    const paymentData = response.data;

    // ===============================
    // Gerar QR Code e copia e cola
    // ===============================
    const qrCodePath = path.join(UPLOADS_DIR, `qrcode_${paymentId}.png`);
    await QRCode.toFile(qrCodePath, paymentData.point_of_interaction.transaction_data.qr_code);

    const copyPastePath = path.join(UPLOADS_DIR, `copiaecola_${paymentId}.txt`);
    fs.writeFileSync(copyPastePath, paymentData.point_of_interaction.transaction_data.qr_code);

    savePaymentDetails(paymentId, {
      mercadoPagoId: paymentData.id,
      status: "pending",
      player_id,
      player_name,
      player_email,
      tournament_id,
      amount,
      paymentMethod: "pix",
      paymentCode,
      qrCodePath,       // caminho do PNG
      copyPastePath,    // caminho do TXT
    });

    res.json({
      message: "Pagamento PIX ArenaX1 criado com sucesso!",
      paymentId,
      paymentCode,
      qrCodeUrl: `/qrcode/${paymentId}`,
      copyAndPasteUrl: `/copiaecola/${paymentId}`,
    });
  } catch (error) {
    console.error("❌ Erro ao criar pagamento PIX:", error.response?.data || error.message);
    res.status(500).json({
      error: "Erro ao criar pagamento PIX.",
      details: error.response?.data || error.message,
    });
  }
});

// ===============================
// 📦 SERVIR QR CODE
// ===============================
app.get("/qrcode/:paymentId", (req, res) => {
  const { paymentId } = req.params;
  const payment = paymentMap.get(paymentId);

  if (!payment || !payment.qrCodePath || !fs.existsSync(payment.qrCodePath)) {
    return res.status(404).json({ error: "QR Code não encontrado." });
  }

  res.sendFile(payment.qrCodePath);
});

// ===============================
// 📄 SERVIR COPIA E COLA
// ===============================
app.get("/copiaecola/:paymentId", (req, res) => {
  const { paymentId } = req.params;
  const payment = paymentMap.get(paymentId);

  if (!payment || !payment.copyPastePath || !fs.existsSync(payment.copyPastePath)) {
    return res.status(404).json({ error: "Código 'copia e cola' não encontrado." });
  }

  res.sendFile(payment.copyPastePath);
});

// ===============================
// 🧾 CONSULTAR STATUS DE PAGAMENTO
// ===============================
app.get("/check-payment-status/:paymentId", async (req, res) => {
  const { paymentId } = req.params;
  const payment = paymentMap.get(paymentId);

  if (!payment) {
    return res.status(404).json({ error: "Pagamento não encontrado." });
  }

  try {
    const response = await axios.get(`${BASE_URL}/v1/payments/${payment.mercadoPagoId}`, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
    });

    const status = response.data.status;
    payment.status = status;
    savePaymentDetails(paymentId, payment);

    res.json({
      paymentId,
      paymentCode: payment.paymentCode,
      status,
      message: status === "approved" ? "Pagamento aprovado!" : "Aguardando pagamento.",
    });
  } catch (error) {
    console.error("Erro ao verificar status:", error);
    res.status(500).json({
      error: "Erro ao verificar status do pagamento.",
      details: error.response?.data || error.message,
    });
  }
});

// ===============================
// 🧹 LIMPEZA AUTOMÁTICA DE ARQUIVOS
// ===============================
const cleanupOldFiles = () => {
  const limit = Date.now() - 24 * 60 * 60 * 1000;
  fs.readdir(UPLOADS_DIR, (err, files) => {
    if (err) return;
    files.forEach((file) => {
      const filePath = path.join(UPLOADS_DIR, file);
      fs.stat(filePath, (err, stats) => {
        if (!err && stats.mtimeMs < limit) {
          fs.unlink(filePath, () => {});
        }
      });
    });
  });
};
setInterval(cleanupOldFiles, 60 * 60 * 1000);

// ===============================
// 🚀 INICIAR SERVIDOR
// ===============================
app.listen(PORT, () => {
  console.log(`✅ ArenaX1 PIX Server rodando na porta ${PORT}`);
});
