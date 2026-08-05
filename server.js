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
 *   -- Config de alertas (capturado a mano, mientras Toteat no reporte estos datos) --
 *   GET    /api/alertas/licencias        -> lista de licencias/permisos
 *   POST   /api/alertas/licencias        -> agrega una (requiere ?key=ADMIN_KEY)
 *   DELETE /api/alertas/licencias/:id    -> elimina una (requiere ?key=ADMIN_KEY)
 *   GET    /api/alertas/presupuesto      -> lista de metas de presupuesto por sucursal/mes
 *   POST   /api/alertas/presupuesto      -> crea/actualiza una meta (requiere ?key=ADMIN_KEY)
 *   GET    /api/alertas/stock            -> lista de insumos con minimo/actual
 *   POST   /api/alertas/stock            -> crea/actualiza un insumo (requiere ?key=ADMIN_KEY)
 *   DELETE /api/alertas/stock/:id        -> elimina un insumo (requiere ?key=ADMIN_KEY)
 *
 * Variables de entorno esperadas: DATABASE_URL (la agrega Railway automatico
 * al enlazar el servicio de Postgres via "Add Reference"), ADMIN_KEY (clave
 * compartida para proteger los POST/DELETE de config de alertas).
 *
 * CORS abierto de lectura (GET) porque las paginas del Control Center son
 * estaticas y pueden vivir en otro dominio (ej. tygr.mx via Hostinger).
 */

const http = require("http");
const { Client } = require("pg");

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "";

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error("Cuerpo JSON invalido: " + err.message));
      }
    });
    req.on("error", reject);
  });
}

function checkAdminKey(url) {
  if (!ADMIN_KEY) throw new Error("ADMIN_KEY no esta configurado en el servidor.");
  const given = url.searchParams.get("key");
  if (given !== ADMIN_KEY) {
    const e = new Error("Clave invalida o faltante (?key=...).");
    e.statusCode = 401;
    throw e;
  }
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

/* ============================= CONFIG DE ALERTAS ============================= */
async function ensureAlertTables(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS alert_state (
      key TEXT PRIMARY KEY,
      status TEXT,
      last_sent TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS license_alerts (
      id SERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      sucursal TEXT,
      vencimiento DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS budget_targets (
      id SERIAL PRIMARY KEY,
      branch TEXT NOT NULL,
      month TEXT NOT NULL,
      presupuesto NUMERIC NOT NULL DEFAULT 0,
      venta_manual NUMERIC NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(branch, month)
    );
    CREATE TABLE IF NOT EXISTS stock_items (
      id SERIAL PRIMARY KEY,
      nombre TEXT NOT NULL,
      sucursal TEXT,
      unidad TEXT,
      minimo NUMERIC NOT NULL DEFAULT 0,
      actual_manual NUMERIC NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function getLicencias() {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    const { rows } = await client.query(
      `SELECT id, nombre, sucursal, vencimiento FROM license_alerts ORDER BY vencimiento ASC;`
    );
    return rows;
  });
}
async function addLicencia({ nombre, sucursal, vencimiento }) {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    const { rows } = await client.query(
      `INSERT INTO license_alerts (nombre, sucursal, vencimiento) VALUES ($1,$2,$3) RETURNING id, nombre, sucursal, vencimiento;`,
      [nombre, sucursal || null, vencimiento]
    );
    return rows[0];
  });
}
async function deleteLicencia(id) {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    await client.query(`DELETE FROM license_alerts WHERE id = $1;`, [id]);
  });
}

async function getPresupuesto() {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    const { rows } = await client.query(
      `SELECT id, branch, month, presupuesto, venta_manual FROM budget_targets ORDER BY month DESC, branch ASC;`
    );
    return rows;
  });
}
async function upsertPresupuesto({ branch, month, presupuesto, venta_manual }) {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    const { rows } = await client.query(
      `INSERT INTO budget_targets (branch, month, presupuesto, venta_manual)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (branch, month) DO UPDATE SET presupuesto = $3, venta_manual = $4, updated_at = NOW()
       RETURNING id, branch, month, presupuesto, venta_manual;`,
      [branch, month, presupuesto || 0, venta_manual || 0]
    );
    return rows[0];
  });
}

async function getStock() {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    const { rows } = await client.query(
      `SELECT id, nombre, sucursal, unidad, minimo, actual_manual FROM stock_items ORDER BY nombre ASC;`
    );
    return rows;
  });
}
async function upsertStock({ id, nombre, sucursal, unidad, minimo, actual_manual }) {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    if (id) {
      const { rows } = await client.query(
        `UPDATE stock_items SET nombre=$2, sucursal=$3, unidad=$4, minimo=$5, actual_manual=$6, updated_at=NOW()
         WHERE id=$1 RETURNING id, nombre, sucursal, unidad, minimo, actual_manual;`,
        [id, nombre, sucursal || null, unidad || null, minimo || 0, actual_manual || 0]
      );
      return rows[0];
    }
    const { rows } = await client.query(
      `INSERT INTO stock_items (nombre, sucursal, unidad, minimo, actual_manual) VALUES ($1,$2,$3,$4,$5)
       RETURNING id, nombre, sucursal, unidad, minimo, actual_manual;`,
      [nombre, sucursal || null, unidad || null, minimo || 0, actual_manual || 0]
    );
    return rows[0];
  });
}
async function deleteStock(id) {
  return withClient(async (client) => {
    await ensureAlertTables(client);
    await client.query(`DELETE FROM stock_items WHERE id = $1;`, [id]);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  try {
    if (path === "/" ) {
      return sendJSON(res, 200, {
        servicio: "TYGR Control Center — API de datos en vivo",
        estado: "activo",
        endpoints: [
          "/api/health", "/api/toteat", "/api/toteat/:endpoint",
          "/api/alertas/licencias", "/api/alertas/presupuesto", "/api/alertas/stock",
        ],
      });
    }

    if (path === "/api/health") {
      return sendJSON(res, 200, { ok: true, hora: new Date().toISOString() });
    }

    if (path === "/api/toteat") {
      const rows = await getAll();
      return sendJSON(res, 200, { fuente: "Toteat API", total: rows.length, resultados: rows });
    }

    const matchToteat = path.match(/^\/api\/toteat\/([a-zA-Z]+)$/);
    if (matchToteat) {
      const endpoint = matchToteat[1];
      const row = await getOne(endpoint);
      if (!row) {
        return sendJSON(res, 404, { error: `No hay datos guardados para "${endpoint}" todavia.` });
      }
      return sendJSON(res, 200, row);
    }

    /* ---------- Licencias ---------- */
    if (path === "/api/alertas/licencias" && req.method === "GET") {
      return sendJSON(res, 200, { resultados: await getLicencias() });
    }
    if (path === "/api/alertas/licencias" && req.method === "POST") {
      checkAdminKey(url);
      const body = await readBody(req);
      if (!body.nombre || !body.vencimiento) {
        return sendJSON(res, 400, { error: "Faltan campos: nombre, vencimiento (YYYY-MM-DD)." });
      }
      return sendJSON(res, 200, await addLicencia(body));
    }
    const matchLicenciaDel = path.match(/^\/api\/alertas\/licencias\/(\d+)$/);
    if (matchLicenciaDel && req.method === "DELETE") {
      checkAdminKey(url);
      await deleteLicencia(matchLicenciaDel[1]);
      return sendJSON(res, 200, { ok: true });
    }

    /* ---------- Presupuesto ---------- */
    if (path === "/api/alertas/presupuesto" && req.method === "GET") {
      return sendJSON(res, 200, { resultados: await getPresupuesto() });
    }
    if (path === "/api/alertas/presupuesto" && req.method === "POST") {
      checkAdminKey(url);
      const body = await readBody(req);
      if (!body.branch || !body.month) {
        return sendJSON(res, 400, { error: "Faltan campos: branch, month (YYYY-MM)." });
      }
      return sendJSON(res, 200, await upsertPresupuesto(body));
    }

    /* ---------- Stock ---------- */
    if (path === "/api/alertas/stock" && req.method === "GET") {
      return sendJSON(res, 200, { resultados: await getStock() });
    }
    if (path === "/api/alertas/stock" && req.method === "POST") {
      checkAdminKey(url);
      const body = await readBody(req);
      if (!body.nombre) {
        return sendJSON(res, 400, { error: "Falta campo: nombre." });
      }
      return sendJSON(res, 200, await upsertStock(body));
    }
    const matchStockDel = path.match(/^\/api\/alertas\/stock\/(\d+)$/);
    if (matchStockDel && req.method === "DELETE") {
      checkAdminKey(url);
      await deleteStock(matchStockDel[1]);
      return sendJSON(res, 200, { ok: true });
    }

    return sendJSON(res, 404, { error: "Ruta no encontrada." });
  } catch (err) {
    return sendJSON(res, err.statusCode || 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`API de datos en vivo escuchando en puerto ${PORT}`);
});
