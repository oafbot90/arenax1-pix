const express = require("express");
const axios = require("axios");
const QRCode = require("qrcode");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");
const path = require("path");
const cors = require("cors");

// Load config from config.json
const CONFIG = JSON.parse(fs.readFileSync("config.json"));
const ACCESS_TOKEN = CONFIG.access_token;
const BASE_URL = "https://api.mercadopago.com";

const app = express();
app.use(express.json());
app.use(cors({ origin: "*" }));

// Create uploads directory if it doesn't exist
const UPLOADS_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR);
}

// In-memory storage for payment mapping
const paymentMap = new Map();

const generatePaymentId = () => uuidv4();

const generateOrderCode = () => {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PED-${timestamp.slice(-4)}${random}`;
};

const savePaymentDetails = (paymentId, details) => {
  paymentMap.set(paymentId, { 
    ...details, 
    createdAt: new Date().toISOString(),
    status: details.status || "pending"
  });
};

// Clean up old files
const cleanupOldFiles = () => {
  const twentyFourHoursAgo = Date.now() - (24 * 60 * 60 * 1000);
  
  fs.readdir(UPLOADS_DIR, (err, files) => {
    if (err) {
      console.error("Error reading uploads directory:", err);
      return;
    }

    files.forEach(file => {
      const filePath = path.join(UPLOADS_DIR, file);
      fs.stat(filePath, (err, stats) => {
        if (err) {
          console.error(`Error getting file stats for ${file}:`, err);
          return;
        }

        if (stats.mtimeMs < twentyFourHoursAgo) {
          fs.unlink(filePath, err => {
            if (err) {
              console.error(`Error deleting old file ${file}:`, err);
            }
          });
        }
      });
    });
  });
};

// Run cleanup every hour
setInterval(cleanupOldFiles, 60 * 60 * 1000);

// PIX payment route - Automatic processing
app.post("/create-pix-payment", async (req, res) => {
  const { total, description, email, items, address, customerInfo } = req.body;

  console.log("Recebendo requisição de pagamento PIX:");
  console.log("Dados recebidos:", { total, description, email, customerInfo });

  if (!total || !description || !email || !customerInfo || !customerInfo.name || !customerInfo.cpf) {
    console.error("Erro: Campos obrigatórios ausentes!");
    return res.status(400).json({
      error: "Parâmetros inválidos. 'total', 'description', 'email', 'name' e 'cpf' são obrigatórios.",
    });
  }

  try {
    const paymentCode = generateOrderCode();
    const paymentId = generatePaymentId();
    const url = `${BASE_URL}/v1/payments`;
    const headers = {
      Authorization: `Bearer ${ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Idempotency-Key": uuidv4(),
    };

    const payload = {
      transaction_amount: parseFloat(total),
      description: `${description} (Código: ${paymentCode})`,
      payment_method_id: "pix",
      payer: {
        email,
        first_name: customerInfo.name,
        last_name: customerInfo.surname,
        identification: {
          type: "CPF",
          number: customerInfo.cpf
        }
      },
      metadata: { payment_code: paymentCode },
    };

    console.log("Enviando pagamento para Mercado Pago:", payload);

    const response = await axios.post(url, payload, { headers });

    console.log("Resposta do Mercado Pago:", response.data);

    if (response.status === 201) {
      const paymentData = response.data;
      savePaymentDetails(paymentId, {
        mercadoPagoId: paymentData.id,
        status: "pending",
        total,
        description,
        email,
        customerInfo,
        items,
        address,
        paymentMethod: "pix",
        paymentCode,
        qrCodeUrl: paymentData.point_of_interaction.transaction_data.qr_code,
        copyAndPaste: paymentData.point_of_interaction.transaction_data.qr_code,
      });

      res.json({
        message: "Pagamento PIX criado com sucesso.",
        paymentId,
        paymentCode,
        qrCodeUrl: `/qrcode/${paymentId}`,
        copyAndPasteUrl: `/copiaecola/${paymentId}`,
      });
    } else {
      console.error("Erro ao criar pagamento PIX:", response.data);
      res.status(response.status).json({
        error: "Erro ao criar pagamento PIX.",
        details: response.data,
      });
    }
  } catch (error) {
    console.error("Erro no servidor ao criar pagamento PIX:", error.message);
    res.status(500).json({
      error: "Erro interno no servidor.",
      details: error.response?.data || error.message,
    });
  }
});

// QR Code access route with payment ID
app.get("/qrcode/:paymentId", (req, res) => {
  const { paymentId } = req.params;
  const payment = paymentMap.get(paymentId);
  
  if (!payment) {
    return res.status(404).json({ error: "Pagamento não encontrado." });
  }

  // If file exists, send it
  if (payment.qrCodePath && fs.existsSync(payment.qrCodePath)) {
    return res.sendFile(payment.qrCodePath);
  }

  // If file doesn't exist but we have the QR code URL, regenerate it
  if (payment.qrCodeUrl) {
    try {
      const qrCodePath = path.join(UPLOADS_DIR, `qrcode_${paymentId}.png`);
      QRCode.toFile(qrCodePath, payment.qrCodeUrl)
        .then(() => {
          payment.qrCodePath = qrCodePath;
          res.sendFile(qrCodePath);
        })
        .catch(error => {
          console.error("Erro ao regenerar QR code:", error);
          res.status(500).json({ error: "Erro ao regenerar QR code." });
        });
    } catch (error) {
      console.error("Erro ao regenerar QR code:", error);
      res.status(500).json({ error: "Erro ao regenerar QR code." });
    }
  } else {
    res.status(404).json({ error: "QR Code não encontrado." });
  }
});

// Copy-paste code access route with payment ID
app.get("/copiaecola/:paymentId", (req, res) => {
  const { paymentId } = req.params;
  const payment = paymentMap.get(paymentId);
  
  if (!payment) {
    return res.status(404).json({ error: "Pagamento não encontrado." });
  }

  // If file exists, send it
  if (payment.copyPastePath && fs.existsSync(payment.copyPastePath)) {
    return res.sendFile(payment.copyPastePath);
  }

  // If file doesn't exist but we have the copy-paste code, regenerate it
  if (payment.copyAndPaste) {
    try {
      const copyPastePath = path.join(UPLOADS_DIR, `copiaecola_${paymentId}.txt`);
      fs.writeFileSync(copyPastePath, payment.copyAndPaste);
      payment.copyPastePath = copyPastePath;
      return res.sendFile(copyPastePath);
    } catch (error) {
      console.error("Erro ao regenerar código copia e cola:", error);
      res.status(500).json({ error: "Erro ao regenerar código copia e cola." });
    }
  } else {
    res.status(404).json({ error: "Código 'copia e cola' não encontrado." });
  }
});

// Check payment status route
app.get("/check-payment-status/:paymentId", async (req, res) => {
  const { paymentId } = req.params;

  const paymentDetails = paymentMap.get(paymentId);
  if (!paymentDetails) {
    return res.status(404).json({ error: "Pagamento não encontrado." });
  }

  try {
    if (paymentDetails.paymentMethod === "pix") {
      const url = `${BASE_URL}/v1/payments/${paymentDetails.mercadoPagoId}`;
      const headers = { Authorization: `Bearer ${ACCESS_TOKEN}` };

      const response = await axios.get(url, { headers });
      
      if (response.data.status === "approved") {
        paymentDetails.status = "approved";
        savePaymentDetails(paymentId, paymentDetails);
      }
    }

    res.json({
      message: "Pagamento PIX criado com sucesso.",
      paymentId,
      paymentCode,
      qrCodeUrl: `/qrcode/${paymentId}`,
      copyAndPasteUrl: `/copiaecola/${paymentId}`,
    });   
  } catch (error) {
    console.error("Error checking payment status:", error);
    res.status(500).json({
      error: "Erro ao verificar status do pagamento.",
      details: error.response?.data || error.message,
    });
  }
});

// Get order details by code route
app.get("/payment-code/:paymentCode", async (req, res) => {
  const { paymentCode } = req.params;

  if (!paymentCode) {
    return res.status(400).json({ error: "Código do pedido é obrigatório." });
  }

  try {
    const paymentDetails = Array.from(paymentMap.values()).find(
      (details) => details.paymentCode === paymentCode
    );

    if (!paymentDetails) {
      return res.status(404).json({ error: "Pedido não encontrado." });
    }

    res.json({
      status: paymentDetails.status,
      details: {
        total: paymentDetails.total,
        description: paymentDetails.description,
        email: paymentDetails.email,
        items: paymentDetails.items || [],
        address: paymentDetails.address || {},
        paymentMethod: paymentDetails.paymentMethod,
        createdAt: paymentDetails.createdAt,
        requiresManualApproval: paymentDetails.requiresManualApproval
      }
    });
  } catch (error) {
    console.error("Erro ao buscar detalhes do pagamento:", error.message);
    res.status(500).json({
      error: "Erro interno no servidor.",
      details: error.message,
    });
  }
});

// List all payments route
app.get("/payments", (req, res) => {
  const payments = Array.from(paymentMap.entries()).map(([paymentId, payment]) => ({
    paymentId,
    paymentCode: payment.paymentCode,
    status: payment.status,
    total: payment.total,
    description: payment.description,
    email: payment.email,
    createdAt: payment.createdAt,
    paymentMethod: payment.paymentMethod
  }));

  res.json(payments);
});

// List all orders route
app.get("/orders", (req, res) => {
  const orders = Array.from(paymentMap.values()).map(order => ({
    paymentCode: order.paymentCode,
    status: order.status,
    total: order.total,
    items: order.items,
    address: order.address,
    paymentMethod: order.paymentMethod,
    createdAt: order.createdAt,
    requiresManualApproval: order.requiresManualApproval
  }));

  res.json(orders);
});

app.post("/create-payment", (req, res) => {
  const { total, description, email, items, address, paymentMethod } = req.body;
  const paymentCode = generateOrderCode();
  const paymentId = generatePaymentId();

  // For card and cash payments, status stays as pending until manually approved
  savePaymentDetails(paymentId, {
    status: "pending",
    total,
    description,
    email,
    items,
    address,
    paymentMethod,
    paymentCode,
    createdAt: new Date().toISOString(),
    requiresManualApproval: true
  });

  res.json({
    message: "Pedido criado com sucesso. Aguardando aprovação manual.",
    paymentId,
    paymentCode,
  });
});

app.put("/order-status/:paymentCode", (req, res) => {
  const { paymentCode } = req.params;
  const { status } = req.body;

  if (!status) {
    return res.status(400).json({ error: "O novo status é obrigatório." });
  }

  // Encontrar o pedido pelo código
  const paymentDetails = Array.from(paymentMap.values()).find(
    (details) => details.paymentCode === paymentCode
  );

  if (!paymentDetails) {
    return res.status(404).json({ error: "Pedido não encontrado." });
  }

  // Atualizar o status do pedido
  paymentDetails.status = status;
  savePaymentDetails(paymentCode, paymentDetails);

  res.json({ message: "Status atualizado com sucesso.", status });
});

app.delete("/orders/:paymentCode", (req, res) => {
  const { paymentCode } = req.params;

  // Encontrar o pedido
  const paymentDetails = Array.from(paymentMap.values()).find(
    (details) => details.paymentCode === paymentCode
  );

  if (!paymentDetails) {
    return res.status(404).json({ error: "Pedido não encontrado." });
  }

  // Remover o pedido do mapa
  paymentMap.delete(paymentCode);

  res.json({ message: "Pedido excluído com sucesso." });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
