'use strict';
/*
 * Авто-вход на сервере (LimboAuth / AuthMe и т.п.), v2.
 *
 *   - СЛЕЖЕНИЕ ЗА ЛОГОМ — в самом лаунчере (Node, опрос каждые 0.5 c):
 *       РАННИЙ СТАРТ: "Connecting to <host>" (любое подключение) → попытки
 *       отправки каждые 0.5 c (до 10): пока мир грузится, MC молча отбрасывает
 *       нажатия (экран загрузки не пропускает ввод — безопасно), как только
 *       лимбо загрузился — первая же попытка логинит, БЕЗ ожидания запроса.
 *       ПРИОРИТЕТ: строка "[CHAT] ... /login|/register" — сервер сам попросил
 *       войти (мир уже загружен) → немедленная отправка.
 *       ДЕТСКТ «Успешный вход» в [CHAT] → глушим все дальнейшие попытки
 *       на 120 c (лишних миганий нет).
 *       FALLBACK: после подключения нет ни запроса, ни успеха 20 c → отправка
 *       всё равно (плагин авторизации без чат-запроса).
 *       Повторный запрос сервера (3 попытки LimboAuth) → повторная
 *       отправка, не чаще раза в 10 c — ретрай при опечатке в пароле.
 *   - ОТПРАВКА — короткоживущий PowerShell (1-2 c), почти невидимая:
 *     окно игры по PID (MainWindowHandle, иначе самое крупное видимое окно
 *     процесса с заголовком), БЕЗ перехвата фокуса (не дёргает окно, играет
 *     даже в свёрнутом виде). ВАЖНО: MC открывает чат не по клавише сразу,
 *     а на следующем тике (~50 мс) — события char с screen==null
 *     выбрасываются, поэтому текст шлётся ЧЕРЕЗ 100 мс после клавиши чата.
 *     Открытие чата НАСТРОЕННОЙ клавишей (key_key.chat из options.txt
 *     сборки), мусорный символ раскладки стирается клавишей Backspace
 *     (WM_KEYDOWN VK_BACK, скан 0x0E), текст команды — WM_CHAR юникодом,
 *     отправка — WM_KEYDOWN ENTER со скан-кодом 0x1C. Текст+Backspace+Enter
 *     одним пакетом (~10 мс) — чат виден лишь 2-3 кадра. Повторную отправку
 *     решает state machine лаунчера по новому запросу сервера.
 */

const fs = require('fs');
const path = require('path');

const FALLBACK_WAIT_SEC = 20; // сколько ждём запрос после "Connecting to"
const SEND_DEDUPE_SEC = 10;   // фолбэк: не раньше 10 c после прошлой отправки
const SPAWN_RETRIES = 3;
const POLL_MS = 200;
const FEEDBACK_WAIT_MS = 2500; // цикл: ждём ответ сервера после попытки
const EARLY_ATTEMPTS = 6;      // до ~15 c — потом фолбэк
const SUCCESS_SUPPRESS_SEC = 120; // после «Успешный вход» попытки глушатся
const PROMPT_GRACE_MS = 1200;  // окно: пусть ответ ранней попытки успеет прийти

// GLFW-имя (key.keyboard.*) -> { vk, scan } (set 1)
const GLFW_KEY_MAP = (() => {
  const scanLetters = { a: 0x1E, b: 0x30, c: 0x2E, d: 0x20, e: 0x12, f: 0x21, g: 0x22, h: 0x23,
    i: 0x17, j: 0x24, k: 0x25, l: 0x26, m: 0x32, n: 0x31, o: 0x18, p: 0x19, q: 0x10, r: 0x13,
    s: 0x1F, t: 0x14, u: 0x16, v: 0x2F, w: 0x11, x: 0x2D, y: 0x15, z: 0x2C };
  const map = {};
  for (const [ch, scan] of Object.entries(scanLetters)) {
    map['key.keyboard.' + ch] = { vk: 0x41 + ch.charCodeAt(0) - 97, scan };
  }
  const scanDigits = { 1: 0x02, 2: 0x03, 3: 0x04, 4: 0x05, 5: 0x06, 6: 0x07, 7: 0x08, 8: 0x09, 9: 0x0A, 0: 0x0B };
  for (const [d, scan] of Object.entries(scanDigits)) {
    map['key.keyboard.' + d] = { vk: 0x30 + Number(d), scan };
  }
  const extra = {
    'key.keyboard.grave': { vk: 0xC0, scan: 0x29 },
    'key.keyboard.grave.accent': { vk: 0xC0, scan: 0x29 },
    'key.keyboard.minus': { vk: 0xBD, scan: 0x0C },
    'key.keyboard.equal': { vk: 0xBB, scan: 0x0D },
    'key.keyboard.left.bracket': { vk: 0xDB, scan: 0x1A },
    'key.keyboard.right.bracket': { vk: 0xDD, scan: 0x1B },
    'key.keyboard.semicolon': { vk: 0xBA, scan: 0x27 },
    'key.keyboard.apostrophe': { vk: 0xDE, scan: 0x28 },
    'key.keyboard.comma': { vk: 0xBC, scan: 0x33 },
    'key.keyboard.period': { vk: 0xBE, scan: 0x34 },
    'key.keyboard.slash': { vk: 0xBF, scan: 0x35 },
    'key.keyboard.backslash': { vk: 0xDC, scan: 0x2B },
    'key.keyboard.space': { vk: 0x20, scan: 0x39 },
    'key.keyboard.tab': { vk: 0x09, scan: 0x0F },
    'key.keyboard.caps.lock': { vk: 0x14, scan: 0x3A },
  };
  Object.assign(map, extra);
  return map;
})();

let dbgStream = null;
function dbg(msg) {
  console.log('[serverauth] ' + msg);
  try {
    if (!dbgStream) {
      dbgStream = fs.createWriteStream(
        path.join(require('os').tmpdir(), 'epic-serverauth-debug.log'), { flags: 'a' });
    }
    dbgStream.write('[' + new Date().toISOString() + '] ' + msg + '\n');
  } catch (e) { /* лог не критичен */ }
}

/** Клавиша чата из options.txt сборки (key_key.chat). fallback — T. */
function readChatKey(gameDir) {
  const fallback = { vk: 0x54, scan: 0x14, name: 'key.keyboard.t (fallback)' };
  try {
    const optPath = path.join(gameDir, 'options.txt');
    if (!fs.existsSync(optPath)) return fallback;
    const line = fs.readFileSync(optPath, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('key_key.chat:'));
    if (!line) return fallback;
    const name = line.slice('key_key.chat:'.length).trim();
    if (/^key\.mouse\./.test(name)) {
      return { vk: 0, scan: 0, name, mouse: true };
    }
    const m = GLFW_KEY_MAP[name.toLowerCase()];
    if (!m) return fallback;
    return { vk: m.vk, scan: m.scan, name };
  } catch (e) {
    return fallback;
  }
}

function buildSendScript(chatKey) {
  return [
    "param($ProcId,$CmdText)",
    '$code = @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class U32 {',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
    '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lp);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);',
    '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }',
    '}',
    '\'@',
    'Add-Type -TypeDefinition $code',
    '',
    '# окно игры по PID: MainWindowHandle, иначе самое крупное видимое окно с заголовком',
    '$proc = Get-Process -Id $ProcId -ErrorAction SilentlyContinue',
    '$deadline = (Get-Date).AddSeconds(30)',
    'while ($proc -and -not $proc.HasExited -and $proc.MainWindowHandle -eq [IntPtr]::Zero -and (Get-Date) -lt $deadline) {',
    '  Start-Sleep -Milliseconds 500',
    '  $proc.Refresh()',
    '}',
    'if (-not $proc -or $proc.HasExited) { exit 1 }',
    '$hwnd = $proc.MainWindowHandle',
    'if ($hwnd -eq [IntPtr]::Zero -or -not [U32]::IsWindowVisible($hwnd)) {',
    '  $global:CAND = New-Object System.Collections.ArrayList',
    '  $cb = [U32+EnumWindowsProc]{ param($h, $lp)',
    '    $wpid = [uint32]0',
    '    [void][U32]::GetWindowThreadProcessId($h, [ref]$wpid)',
    '    if ($wpid -eq $ProcId -and [U32]::IsWindowVisible($h) -and [U32]::GetWindowTextLength($h) -gt 0) {',
    '      $r = New-Object U32+RECT',
    '      [void][U32]::GetWindowRect($h, [ref]$r)',
    '      $area = [Math]::Abs(($r.R - $r.L) * ($r.B - $r.T))',
    '      [void]$global:CAND.Add(@{ H = $h; Area = $area })',
    '    }',
    '    return $true',
    '  }',
    '  [void][U32]::EnumWindows($cb, [IntPtr]::Zero)',
    '  $best = $global:CAND | Sort-Object { -($_.Area) } | Select-Object -First 1',
    '  if ($best) { $hwnd = $best.H } else { exit 2 }',
    '}',
    '',
    '# 1) открыть чат НАСТРОЕННОЙ клавишей (VK+скан из options.txt)',
    '$vk = [int]' + chatKey.vk,
    '$scan = [int]' + chatKey.scan,
    '[U32]::PostMessage($hwnd, 0x100, [IntPtr]$vk, [IntPtr](($scan -shl 16) -bor 1)) | Out-Null',
    '[U32]::PostMessage($hwnd, 0x101, [IntPtr]$vk, [IntPtr](($scan -shl 16) -bor 0xC0000000)) | Out-Null',
    '# 2) ждём тик игры: MC открывает чат в тике (~50 мс), события char с',
    '#    screen==null выбрасываются — текст нужно слать ПОСЛЕ открытия',
    'Start-Sleep -Milliseconds 100',
    '# 3) страховка-бэкспейс (поле пустое — no-op; чистит случайный мусор от',
    '#    раскладки) + текст + Enter одним пакетом ~10 мс — чат виден 2-3 кадра',
    '[U32]::PostMessage($hwnd, 0x100, [IntPtr]0x08, [IntPtr](0x0E0001)) | Out-Null',
    '[U32]::PostMessage($hwnd, 0x101, [IntPtr]0x08, [IntPtr](0xC00E0000)) | Out-Null',
    '# 4) текст команды: WM_CHAR юникодом — раскладка не важна',
    'foreach ($ch in $CmdText.ToCharArray()) {',
    '  [U32]::PostMessage($hwnd, 0x102, [IntPtr][int]$ch, [IntPtr]0) | Out-Null',
    '}',
    '# 5) отправить: ENTER со скан-кодом 0x1C',
    '[U32]::PostMessage($hwnd, 0x100, [IntPtr]0x0D, [IntPtr]0x1C0001) | Out-Null',
    '[U32]::PostMessage($hwnd, 0x101, [IntPtr]0x0D, [IntPtr]0xC01C0000) | Out-Null',
    'exit 0',
  ].join('\r\n');
}

/** Короткоживущая отправка "/login <password>" в окно игры gamePid.
 *  sendFile заранее записан (один раз на сессию) — без перезаписи не будет
 *  EBUSY при перекрытии попыток. Резолвится КОДОМ ВЫХОДА скрипта — так
 *  ранний цикл не наслаивает попытки друг на друга.
 *  Ретраи только на ошибку спавна (EPERM от AV). */
function sendLogin(password, gamePid, chatKey, sendFile) {
  return new Promise((resolve) => {
    if (!chatKey || chatKey.mouse || !sendFile) {
      dbg('авто-отправка невозможна (' + (chatKey && chatKey.name) + ')');
      resolve(-1);
      return;
    }
    let attempt = 0;
    const attemptOnce = () => {
      attempt++;
      let failed = false;
      let child = null;
      try {
        child = require('child_process').spawn('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', sendFile,
          '-ProcId', String(gamePid),
          '-CmdText', '/login ' + String(password),
        ], { stdio: 'ignore', windowsHide: true });
        dbg('отправка: спавн, попытка ' + attempt + ' (pid ' + child.pid + '), клавиша чата: ' + chatKey.name);
      } catch (e) {
        failed = true;
        dbg('спавн исключение (попытка ' + attempt + '): ' + e.message);
      }
      if (child) {
        child.on('error', (e) => {
          failed = true;
          dbg('спавн error (попытка ' + attempt + '): ' + e.message);
        });
        child.on('exit', (code) => {
          dbg('скрипт отправки завершился, код ' + code);
          if (code !== 0) dbg('ВАЖНО: окно игры не найдено/не отправлено (код ' + code + ')');
          resolve(code || 0);
        });
      }
      if (failed && attempt < SPAWN_RETRIES) {
        setTimeout(attemptOnce, 1500);
        return;
      }
      if (failed) resolve(-1);
    };
    attemptOnce();
  });
}

/** Слежение за логом игры и авто-отправка "/login <password>".
 *  Ранний старт: попытки сразу после "Connecting to" (пока мир грузится,
 *  MC отбрасывает ввод безопасно). Запрос сервера [CHAT] — немедленная
 *  отправка. «Успешный вход» глушит попытки. Клавиша чата — из options.txt
 *  рядом с logFile (<gameDir>/options.txt). */
function scheduleServerAuth(password, logFile, gamePid) {
  try {
    if (!gamePid) {
      dbg('нет PID игры — авто-/login пропущен');
      return false;
    }
    const gameDir = path.dirname(path.dirname(String(logFile || '')));
    const chatKey = readChatKey(gameDir);
    if (chatKey.mouse) {
      dbg('чат назначен на кнопку мыши (' + chatKey.name + ') — авто-/login невозможен');
      return false;
    }
    dbg('слежение за логом запущено (pid ' + gamePid + '), клавиша чата: ' + chatKey.name);
    dbg('лог игры: ' + logFile);

    // скрипт отправки пишем ОДИН раз на сессию (контент зависит только от chatKey)
    const sendFile = path.join(require('os').tmpdir(), 'epic-serverauth-send.ps1');
    try {
      fs.writeFileSync(sendFile, buildSendScript(chatKey), 'utf8');
    } catch (e) {
      dbg('не удалось записать скрипт отправки: ' + e.message);
      return false;
    }

    let pos = 0;
    let lastSentAt = 0;
    let connectAt = 0;
    let lastConnectingAt = 0;
    let loggedInAt = 0;
    let lastLoopSendAt = 0;
    let promptPending = false;
    let loopActive = false;    // цикл ранних попыток после "Connecting to"
    let attemptsLeft = 0;
    let inflight = null;       // выполняющийся sendLogin — отправки строго по очереди
    let stopped = false;

    const alive = () => {
      try { process.kill(gamePid, 0); return true; } catch (e) { return false; }
    };
    const sinceSend = () => (Date.now() - lastSentAt) / 1000;
    const sinceSuccess = () => (Date.now() - loggedInAt) / 1000;
    const stopLoop = () => { loopActive = false; attemptsLeft = 0; };
    // сериализованная отправка: не начинаем новую, пока не отработала прошлая
    const send = (why) => {
      const doSend = () => {
        if (stopped || !alive()) return;
        lastSentAt = Date.now();
        dbg('отправка /login (' + why + ')');
        inflight = sendLogin(password, gamePid, chatKey, sendFile).then(() => { inflight = null; });
      };
      if (inflight) { inflight.then(doSend); } else { doSend(); }
    };

    const tick = () => {
      if (stopped) return;
      try {
        if (!alive()) {
          dbg('игра закрылась — слежение остановлено');
          stopped = true;
          stopLoop();
          return;
        }
        if (fs.existsSync(logFile)) {
          const txt = fs.readFileSync(logFile, 'utf8');
          if (txt.length < pos) pos = 0;
          if (txt.length > pos) {
            const chunk = txt.slice(pos);
            const cut = chunk.lastIndexOf('\n');
            if (cut >= 0) {
              const newPart = chunk.slice(0, cut + 1);
              pos += newPart.length;
              for (const line of newPart.split(/\r?\n/)) {
                if (line.includes('[CHAT]')) {
                  // сервер отвечает в чате — цикл ранних попыток завершился,
                  // дальше диалог ведут обработчик запроса и фолбэк
                  stopLoop();
                  if (/Успешный вход|успешно авторизовались|logged in successfully|successfully logged/i.test(line)) {
                    if (!loggedInAt) dbg('успешный вход зафиксирован — попытки заглушены');
                    loggedInAt = Date.now();
                    promptPending = false;
                    connectAt = 0;
                  } else if (/\/login|\/register/.test(line)) {
                    if (!promptPending) dbg('триггер: [CHAT]-запрос авторизации');
                    promptPending = true;
                  }
                } else if (line.includes('Connecting to ')) {
                  if (!connectAt) dbg('триггер: Connecting to');
                  connectAt = Date.now();
                  if (Date.now() - lastConnectingAt > 3000) {
                    lastConnectingAt = Date.now();
                    loggedInAt = 0;   // новое подключение — подавление снимаем
                    promptPending = false;
                    stopLoop();
                    loopActive = true;
                    attemptsLeft = EARLY_ATTEMPTS;
                    lastLoopSendAt = 0;
                    dbg('ранний старт: до ' + EARLY_ATTEMPTS + ' попыток, ждём ответ сервера после каждой');
                  }
                }
              }
            }
          }
        }
        // 1) запрос сервера: мир точно загружен — окно благодати (пусть ответ
        //    от ранней попытки успеет прийти), затем решение
        if (promptPending) {
          promptPending = false;
          connectAt = 0;
          setTimeout(() => {
            if (stopped || !alive()) return;
            if (sinceSuccess() <= SUCCESS_SUPPRESS_SEC) {
              dbg('запрос сервера пропущен: вход уже выполнен');
              return;
            }
            if (inflight) {
              dbg('запрос сервера пропущен: отправка ещё выполняется');
              return;
            }
            send('запрос сервера [CHAT]');
          }, PROMPT_GRACE_MS);
        }
        // 2) цикл ранних попыток: шлём, ждём фидбэк (любая [CHAT]-строка),
        //    нет фидбэка — мир ещё грузится, пробуем снова
        else if (loopActive) {
          if (loggedInAt || !attemptsLeft) {
            stopLoop();
          } else if (!inflight && Date.now() - lastLoopSendAt > FEEDBACK_WAIT_MS) {
            attemptsLeft--;
            lastLoopSendAt = Date.now();
            dbg('ранняя попытка (осталось ' + attemptsLeft + ')');
            send('ранняя попытка');
          }
        }
        // 3) фолбэк: подключение есть, чат молчит (плагин без запроса) — шлём
        else if (connectAt && (Date.now() - connectAt) / 1000 > FALLBACK_WAIT_SEC) {
          connectAt = 0;
          if (sinceSend() > SEND_DEDUPE_SEC && sinceSuccess() > SUCCESS_SUPPRESS_SEC) {
            send('fallback после Connecting to');
          }
        }
      } catch (e) {
        dbg('ошибка опроса: ' + e.message);
      }
      if (!stopped) setTimeout(tick, POLL_MS);
    };
    tick();
    return true;
  } catch (e) {
    dbg('не удалось запланировать: ' + e.message);
    return false;
  }
}

module.exports = {
  readChatKey,
  buildSendScript,
  scheduleServerAuth,
  sendLogin,
  GLFW_KEY_MAP,
  FALLBACK_WAIT_SEC,
  SEND_DEDUPE_SEC,
  FEEDBACK_WAIT_MS,
  EARLY_ATTEMPTS,
  SUCCESS_SUPPRESS_SEC,
  PROMPT_GRACE_MS,
};
