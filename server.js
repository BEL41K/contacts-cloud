const express = require("express");
const { DatabaseSync } = require("node:sqlite");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const db = new DatabaseSync(process.env.DB_FILE || "contacts.db");

// таблица контактов
db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    name  TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    city  TEXT
  )
`);

// бесплатное облако стирает файл базы при перезапуске, поэтому пустую базу заполняем примерами
if (db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n === 0) {
  const add = db.prepare("INSERT INTO contacts (name, phone, email, city) VALUES (?, ?, ?, ?)");
  add.run("Анна Примерова", "+7 900 000-00-01", "anna@example.com", "Москва");
  add.run("Борис Тестов", "+7 900 000-00-02", "boris@example.com", "Омск");
}

const app = express();
app.use(express.json());           // разбор JSON в теле запроса
app.use(express.static("public")); // клиентская страница

function checkContact(body) {
  if (!body.name || !body.phone) return "Поля name и phone обязательны";
  return null;
}

// GET /api/contacts — список всех контактов
app.get("/api/contacts", (req, res) => {
  const rows = db.prepare("SELECT * FROM contacts ORDER BY name").all();
  res.json(rows);
});

// POST /api/contacts — создать контакт
app.post("/api/contacts", (req, res) => {
  const error = checkContact(req.body);
  if (error) return res.status(400).json({ error });
  const { name, phone, email = "", city = "" } = req.body;
  const result = db.prepare("INSERT INTO contacts (name, phone, email, city) VALUES (?, ?, ?, ?)")
    .run(name, phone, email, city);
  notifyAll({ changed: true });
  res.status(201).json({ id: Number(result.lastInsertRowid), name, phone, email, city });
});

// GET /api/contacts/:id — один контакт
app.get("/api/contacts/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM contacts WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Контакт не найден" });
  res.json(row);
});

// PUT /api/contacts/:id — изменить контакт
app.put("/api/contacts/:id", (req, res) => {
  const error = checkContact(req.body);
  if (error) return res.status(400).json({ error });
  const { name, phone, email = "", city = "" } = req.body;
  const result = db.prepare("UPDATE contacts SET name = ?, phone = ?, email = ?, city = ? WHERE id = ?")
    .run(name, phone, email, city, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: "Контакт не найден" });
  notifyAll({ changed: true });
  res.json({ id: Number(req.params.id), name, phone, email, city });
});

// DELETE /api/contacts/:id — удалить контакт
app.delete("/api/contacts/:id", (req, res) => {
  const result = db.prepare("DELETE FROM contacts WHERE id = ?").run(req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: "Контакт не найден" });
  notifyAll({ changed: true });
  res.status(204).end();
});

// GET /api/weather?city=Омск — прокси: сервер сам спрашивает OpenWeatherMap.
// Ключ берётся из переменной окружения OWM_KEY и в браузер не попадает.
const cache = new Map(); // город -> { time, data }, чтобы не тратить лимит ключа
app.get("/api/weather", async (req, res) => {
  const city = String(req.query.city || "").trim().toLowerCase().slice(0, 60);
  if (!city) return res.status(400).json({ error: "Укажите city" });

  const saved = cache.get(city);
  if (saved && Date.now() - saved.time < 10 * 60 * 1000) return res.json(saved.data);

  try {
    const params = new URLSearchParams({ q: city, units: "metric", lang: "ru", appid: process.env.OWM_KEY });
    const answer = await fetch(`https://api.openweathermap.org/data/2.5/weather?${params}`,
      { signal: AbortSignal.timeout(10000) });
    if (answer.status === 404) return res.status(404).json({ error: "Город не найден" });
    if (!answer.ok) return res.status(502).json({ error: `Сервис погоды ответил ${answer.status}` });
    const w = await answer.json();
    const data = { city: w.name, temp: Math.round(w.main.temp), description: w.weather[0].description };
    if (cache.size > 500) cache.clear();
    cache.set(city, { time: Date.now(), data });
    res.json(data);
  } catch {
    res.status(502).json({ error: "Сервис погоды недоступен" });
  }
});

const server = app.listen(PORT, () => console.log(`Сервер запущен, порт ${PORT}`));

// WebSocket на том же порту: сервер сам сообщает открытым страницам об изменениях.
// Сами данные идут через REST, по каналу приходит только сигнал.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 1024 });

function notifyAll(message) {
  wss.clients.forEach(client => client.send(JSON.stringify(message)));
}
const sendOnline = () => notifyAll({ online: wss.clients.size });

wss.on("connection", client => {
  client.alive = true;
  client.on("pong", () => { client.alive = true; });
  client.on("error", () => {});   // обрыв у одного посетителя не должен ронять сервер
  client.on("close", sendOnline);
  sendOnline();
});

// раз в 30 секунд проверяем связь и убираем пропавших, чтобы счётчик был верным
setInterval(() => wss.clients.forEach(client => {
  if (!client.alive) return client.terminate();
  client.alive = false;
  client.ping();
}), 30000);
