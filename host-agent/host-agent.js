function startAgent(embedded){
// ============================================================
// SkyNix · агент хоста
// Работает на компьютере, где запущен сервер Minecraft. Раз в минуту связывается с воркером:
//   - сообщает, запущен ли сервер и кто играет;
//   - получает команды Архонта из приложения: start, stop, restart, say.
// Агент выполняет ТОЛЬКО эти четыре команды и запускает ТОЛЬКО файл из папки сервера.
// Запуск: node host-agent.js   (настройки в agent-config.json рядом с файлом)
// ============================================================

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const CONFIG_PATH = process.env.SKYNIX_AGENT_CONFIG || path.join(__dirname, "agent-config.json");

function loadConfig() {
    let raw;

    try {
        raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
    catch (error) {
        console.error("Не удалось прочитать agent-config.json:", error.message);
        process.exit(1);
    }

    const config = {
        workerUrl: String(raw.workerUrl || "").replace(/\/+$/, ""),
        hostKey: String(raw.hostKey || ""),
        serverDir: path.resolve(String(raw.serverDir || ".")),
        startCommand: String(raw.startCommand || "start.bat"),
        port: Number(raw.port) || 25565,
        rcon: raw.rcon && raw.rcon.password ? { host: raw.rcon.host || "127.0.0.1", port: Number(raw.rcon.port) || 25575, password: String(raw.rcon.password) } : null,
        stopWaitSeconds: Number(raw.stopWaitSeconds) || 90,
        minPollMs: Number(raw.minPollMs) || 10000,
        maxPollMs: Number(raw.maxPollMs) || 300000,
        allowInsecure: raw.allowInsecure === true
    };

    if (!config.workerUrl || !/^https:\/\//.test(config.workerUrl) && !(config.allowInsecure && /^http:\/\/(127\.0\.0\.1|localhost)/.test(config.workerUrl))) {
        console.error("В agent-config.json нужен workerUrl вида https://… (адрес Discord-воркера).");
        process.exit(1);
    }

    if (config.hostKey.length < 20) {
        console.error("В agent-config.json нужен длинный hostKey (тот же, что секрет HOST_KEY в воркере).");
        process.exit(1);
    }

    return config;
}

const config = embedded || loadConfig();
const logFile = path.join(embedded?.logDir||__dirname, "agent.log");
let stopped=false,timer;

function log(message) {
    const line = `${new Date().toISOString()} ${message}`;

    console.log(line);

    try {
        if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.renameSync(logFile, logFile + ".old");
        fs.appendFileSync(logFile, line + "\n");
    }
    catch { }
}

const clean = (value, max) => String(value == null ? "" : value).replace(/§./g, "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/* ---------------- состояние сервера ---------------- */

function isRunning() {
    return new Promise(resolve => {
        const socket = net.connect({ host: "127.0.0.1", port: config.port });
        const done = value => { socket.destroy(); resolve(value); };

        socket.setTimeout(1500, () => done(false));
        socket.once("connect", () => done(true));
        socket.once("error", () => done(false));
    });
}

/* ---------------- RCON (протокол Minecraft) ---------------- */

function rconPacket(id, type, body) {
    const payload = Buffer.from(body, "utf8");
    const buffer = Buffer.alloc(14 + payload.length);

    buffer.writeInt32LE(10 + payload.length, 0);
    buffer.writeInt32LE(id, 4);
    buffer.writeInt32LE(type, 8);
    payload.copy(buffer, 12);

    return buffer;
}

function rcon(command, timeout) {
    return new Promise((resolve, reject) => {
        if (!config.rcon) { reject(new Error("RCON не настроен")); return; }

        const socket = net.connect({ host: config.rcon.host, port: config.rcon.port });
        let pending = Buffer.alloc(0);
        let stage = "auth";
        let finished = false;

        const finish = (error, value) => {
            if (finished) return;
            finished = true;
            socket.destroy();
            error ? reject(error) : resolve(value);
        };

        socket.setTimeout(timeout || 6000, () => finish(new Error("RCON не отвечает")));
        socket.once("error", error => finish(new Error("RCON недоступен: " + error.message)));
        socket.once("connect", () => socket.write(rconPacket(1, 3, config.rcon.password)));

        socket.on("data", chunk => {
            pending = Buffer.concat([pending, chunk]);

            while (pending.length >= 4) {
                const size = pending.readInt32LE(0);

                if (pending.length < 4 + size) return;

                const id = pending.readInt32LE(4);
                const type = pending.readInt32LE(8);
                const body = pending.slice(12, 4 + size - 2).toString("utf8");

                pending = pending.slice(4 + size);

                if (stage === "auth") {
                    // Ответ на вход приходит пакетом типа 2; id -1 означает неверный пароль
                    if (type !== 2) continue;
                    if (id === -1) { finish(new Error("RCON: неверный пароль")); return; }

                    stage = "command";
                    socket.write(rconPacket(2, 2, command));
                }
                else if (id === 2) {
                    finish(null, body);
                    return;
                }
            }
        });

        socket.on("close", () => { if (stage === "command") finish(null, ""); });
    });
}

async function playerList() {
    if (!config.rcon) return [];

    try {
        const text = await rcon("list", 4000);
        const after = text.split(":").slice(1).join(":");

        return after.split(",").map(name => clean(name, 24)).filter(Boolean).slice(0, 100);
    }
    catch {
        return [];
    }
}

/* ---------------- команды ---------------- */

function startServer() {
    const target = path.resolve(config.serverDir, config.startCommand);

    // запускаем только файл внутри папки сервера
    if (!target.startsWith(config.serverDir + path.sep) || !fs.existsSync(target)) {
        throw new Error("Файл запуска не найден в папке сервера: " + config.startCommand);
    }

    const windows = process.platform === "win32";
    const child = windows
        ? spawn("cmd.exe", ["/d","/c",embedded?"start.bat":target], { cwd: config.serverDir, detached: true, stdio: "ignore" })
        : spawn("sh", [target], { cwd: config.serverDir, detached: true, stdio: "ignore" });

    child.on("error", error => log("Ошибка запуска сервера: " + error.message));
    child.unref();
}

async function waitFor(state, seconds) {
    const until = Date.now() + seconds * 1000;

    while (Date.now() < until) {
        if ((await isRunning()) === state) return true;

        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    return false;
}

async function runCommand(command) {
    const action = String(command && command.action || "");

    try {
        if (action === "start") {
            if (await isRunning()) return { ok: true, message: "Сервер уже запущен." };

            startServer();

            return { ok: true, message: "Запуск отправлен." };
        }

        if (action === "stop" || action === "restart") {
            if (!(await isRunning())) {
                if (action === "stop") return { ok: true, message: "Сервер уже остановлен." };
            }
            else {
                await rcon("stop", 8000);

                if (!(await waitFor(false, config.stopWaitSeconds))) return { ok: false, message: "Сервер не остановился за " + config.stopWaitSeconds + " с." };
            }

            if (action === "stop") return { ok: true, message: "Сервер остановлен." };

            startServer();

            return { ok: true, message: "Перезапуск: сервер остановлен и запускается." };
        }

        if (action === "say") {
            const text = clean(command.text, 200);

            if (!text) return { ok: false, message: "Пустое сообщение." };
            if (!(await isRunning())) return { ok: false, message: "Сервер не запущен." };

            await rcon("say " + text, 5000);

            return { ok: true, message: "Сообщение отправлено." };
        }

        return { ok: false, message: "Неизвестная команда." };
    }
    catch (error) {
        return { ok: false, message: clean(error.message, 160) };
    }
}

/* ---------------- связь с воркером ---------------- */

let results = [];
let failures = 0;

async function tick() {
    let next = 60000;

    try {
        const running = await isRunning();
        const players = running ? await playerList() : [];

        const response = await fetch(config.workerUrl + "/api/host/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Host-Key": config.hostKey },
            body: JSON.stringify({ running, players, note: running ? "" : "Сервер выключен", results }),
            signal: AbortSignal.timeout(20000)
        });

        if (!response.ok) throw new Error("воркер ответил " + response.status);

        const data = await response.json();

        results = [];
        failures = 0;
        next = Number(data.next) || 60000;

        if(stopped)return;
        for (const command of Array.isArray(data.commands) ? data.commands.slice(0, 5) : []) {
            log("Команда от " + clean(command.by, 40) + ": " + clean(command.action, 12));

            const outcome = await runCommand(command);

            log("Результат: " + (outcome.ok ? "успешно" : "ошибка") + ", " + outcome.message);
            results.push({ id: clean(command.id, 24), ok: outcome.ok, message: outcome.message });
            next = 3000;
        }
    }
    catch (error) {
        failures += 1;
        next = Math.min(300000, 20000 * failures);
        log("Нет связи с воркером: " + clean(error.message, 120) + ". Повтор через " + Math.round(next / 1000) + " с.");
    }

    if(!stopped)timer=setTimeout(tick, Math.min(config.maxPollMs, Math.max(config.minPollMs, next)));
}

log("Агент SkyNix запущен. Воркер: " + config.workerUrl + ", папка сервера: " + config.serverDir + ", RCON: " + (config.rcon ? "включён" : "выключен"));

tick();

return ()=>{stopped=true;clearTimeout(timer)};
}
module.exports=startAgent;
if(require.main===module)startAgent();
