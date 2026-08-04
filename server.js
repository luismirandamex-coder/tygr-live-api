/**
 * TYGR Control Center — API de datos en vivo
 * ------------------------------------------------------------
 * Sirve en JSON lo que el worker sync-toteat.js guarda en Postgres
 * (tabla toteat_sync), para que las paginas HTML del Control Center
 * dejen de depender de datos estaticos de prueba.
 *
 * Endpoints:
 *   GET /                          -> estado del servicio
 *   GET /api/health                -> chequeo simple
 *   GET /api/toteat                -> todos los endpoints sincronizados (resumen + data)
 *   GET /api/toteat/:endpoint      -> un endpoint especifico (shiftstatus, tables, sales,
 *                                     collection, products, accountingmovements,
 *                                     inventorystate, salesbywaiter)
 *
 * Variables de entorno esperadas: DATABASE_URL (la agrega Railway automatico
 * al enlazar el servicio de Postgres via "Add Reference").
 *
 * CORS abierto de lectura (GET) porque las paginas del Control Center son
 * estaticas y pueden vivir en otro dominio (ej. tygr.mx via Hostinger).
 */

const http = require("http");
const { Client } = require("pg");

const PORT = process.env.PORT || 3000;

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function withClient(fn) {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "Falta DATABASE_URL. En Railway, en este servicio -> Variables -> New Variable -> Add Reference -> Postgres -> DATABASE_URL."
    );
  }
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function getAll() {
  return withClient(async (client) => {
    const { rows } = await client.query(
      `SELECT endpoint, fuente, actualizado, data, last_error FROM toteat_sync ORDER BY endpoint;`
    );
    return rows;
  });
}

async function getOne(endpoint) {
  return withClient(async (client) => {
    const { rows } = await client.query(
      `SELECT endpoint, fuente, actualizado, data, last_error FROM toteat_sync WHERE endpoint = $1;`,
      [endpoint]
    );
    return rows[0] || null;
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
    });
    return res.end();
  }

  try {
    if (path === "/" ) {
      return sendJSON(res, 200, {
        servicio: "TYGR Control Center — API de datos en vivo",
        estado: "activo",
        endpoints: ["/api/health", "/api/toteat", "/api/toteat/:endpoint"],
      });
    }

    if (path === "/api/health") {
      return sendJSON(res, 200, { ok: true, hora: new Date().toISOString() });
    }

    if (path === "/api/toteat") {
      const rows = await getAll();
      return sendJSON(res, 200, { fuente: "Toteat API", total: rows.length, resultados: rows });
    }

    const match = path.match(/^\/api\/toteat\/([a-zA-Z]+)$/);
    if (match) {
      const endpoint = match[1];
      const row = await getOne(endpoint);
      if (!row) {
        return sendJSON(res, 404, { error: `No hay datos guardados para "${endpoint}" todavia.` });
      }
      return sendJSON(res, 200, row);
    }

    return sendJSON(res, 404, { error: "Ruta no encontrada." });
  } catch (err) {
    return sendJSON(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`API de datos en vivo escuchando en puerto ${PORT}`);
});
