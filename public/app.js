const state = {
  config: null,
  user: null,
  game: null,
  current: "",
  busy: false,
};

const KEYS = [
  ..."QWERTYUIOP".split(""),
  ..."ASDFGHJKL".split(""),
  "DELETE",
  ..."ZXCVBNM".split(""),
  "ENTER",
];

const $ = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Request failed.");
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function setMessage(text) {
  $("message").textContent = text;
}

function show(id, visible) {
  $(id).classList.toggle("hidden", !visible);
}

function waitForGoogle() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.google?.accounts?.id) {
        clearInterval(timer);
        resolve(window.google);
      } else if (Date.now() - started > 10000) {
        clearInterval(timer);
        reject(new Error("Google sign-in could not load."));
      }
    }, 100);
  });
}

async function renderSignIn() {
  show("signin-panel", true);
  show("game-layout", false);
  show("admin-panel", false);
  show("logout", false);
  try {
    const google = await waitForGoogle();
    google.accounts.id.initialize({
      client_id: state.config.googleClientId,
      callback: handleCredential,
      hd: state.config.allowedDomains[0],
      ux_mode: "popup",
    });
    $("google-button").replaceChildren();
    google.accounts.id.renderButton($("google-button"), {
      theme: "outline",
      size: "large",
      shape: "pill",
      text: "signin_with",
    });
  } catch (error) {
    $("signin-error").textContent = error.message;
  }
}

async function handleCredential(response) {
  $("signin-error").textContent = "";
  try {
    const data = await api("/api/auth/google", {
      method: "POST",
      body: JSON.stringify({ credential: response.credential }),
    });
    state.user = data.user;
    await startGame();
  } catch (error) {
    $("signin-error").textContent = error.message;
  }
}

async function startGame() {
  show("signin-panel", false);
  show("game-layout", true);
  show("logout", true);
  show("admin-panel", Boolean(state.user?.isAdmin));
  const data = await api("/api/game");
  state.game = data.game;
  renderGame();
  if (state.game.solved) {
    setMessage(`You solved it in ${state.game.attempts} of ${state.game.maxAttempts} attempts. Your result is recorded.`);
  } else if (state.game.completed) {
    setMessage("You have used all six attempts. Your result is recorded.");
  } else if (state.game.attempts > 0) {
    setMessage("Welcome back. Your previous guesses have been restored.");
  } else {
    setMessage("Enter a five-letter holiday word to begin.");
  }
  await Promise.all([loadLeaderboard(), state.user?.isAdmin ? loadAdmin() : Promise.resolve()]);
}

function keyboardStatuses() {
  const statuses = {};
  const rank = { absent: 1, present: 2, correct: 3 };
  for (const row of state.game?.rows || []) {
    row.guess.split("").forEach((letter, index) => {
      const status = row.statuses[index];
      if (!statuses[letter] || rank[status] > rank[statuses[letter]]) statuses[letter] = status;
    });
  }
  return statuses;
}

function renderGame() {
  const game = state.game;
  const board = $("board");
  board.replaceChildren();
  for (let rowIndex = 0; rowIndex < game.maxAttempts; rowIndex += 1) {
    const savedRow = game.rows[rowIndex];
    const guess = savedRow?.guess || (rowIndex === game.rows.length && !game.completed ? state.current : "");
    for (let column = 0; column < 5; column += 1) {
      const tile = document.createElement("div");
      const letter = guess[column] || "";
      const status = savedRow?.statuses[column];
      tile.className = `tile ${status || ""} ${letter && !status ? "filled" : ""}`;
      tile.textContent = letter;
      tile.setAttribute("aria-label", `${letter || "Empty"}${status ? `, ${status}` : ""}`);
      board.appendChild(tile);
    }
  }

  $("attempts").textContent = `Attempts: ${game.attempts} of ${game.maxAttempts}`;
  const statuses = keyboardStatuses();
  const keyboard = $("keyboard");
  keyboard.replaceChildren();
  for (const key of KEYS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `key ${statuses[key] || ""} ${key.length > 1 ? "wide" : ""} ${key === "ENTER" ? "enter" : ""}`;
    button.textContent = key === "DELETE" ? "Delete" : key === "ENTER" ? "Enter" : key;
    button.disabled = game.completed || state.busy;
    button.setAttribute("aria-label", key.length > 1 ? key.toLowerCase() : `Letter ${key}`);
    button.addEventListener("click", () => handleKey(key));
    keyboard.appendChild(button);
  }
}

async function submitGuess() {
  if (state.current.length !== 5) {
    setMessage("Your guess must contain five letters.");
    return;
  }
  state.busy = true;
  renderGame();
  try {
    const data = await api("/api/guess", {
      method: "POST",
      body: JSON.stringify({ guess: state.current }),
    });
    state.game = data.game;
    state.current = "";
    if (state.game.solved) {
      setMessage(`Solved in ${state.game.attempts} of ${state.game.maxAttempts} attempts. Your result is recorded.`);
      celebrate();
    } else if (state.game.completed) {
      setMessage("No attempts left. Your result is recorded.");
    } else {
      setMessage("Keep going. You are getting warmer.");
    }
    await Promise.all([loadLeaderboard(), state.user?.isAdmin ? loadAdmin() : Promise.resolve()]);
  } catch (error) {
    if (error.data?.game) state.game = error.data.game;
    setMessage(error.message);
  } finally {
    state.busy = false;
    renderGame();
  }
}

function handleKey(key) {
  if (!state.game || state.game.completed || state.busy) return;
  if (key === "ENTER") {
    submitGuess();
    return;
  }
  if (key === "DELETE") {
    state.current = state.current.slice(0, -1);
  } else if (/^[A-Z]$/.test(key) && state.current.length < 5) {
    state.current += key;
  }
  renderGame();
}

document.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement || $("game-layout").classList.contains("hidden")) return;
  if (event.key === "Enter") handleKey("ENTER");
  else if (event.key === "Backspace") handleKey("DELETE");
  else if (/^[a-zA-Z]$/.test(event.key)) handleKey(event.key.toUpperCase());
});

async function loadLeaderboard() {
  const data = await api("/api/leaderboard");
  $("leaderboard-stats").textContent = `${data.participants} played | ${data.solved} solved`;
  const list = $("leaderboard-list");
  list.replaceChildren();
  if (!data.leaders.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No one has solved it yet.";
    list.appendChild(empty);
    return;
  }
  for (const leader of data.leaders) {
    const item = document.createElement("li");
    if (leader.isYou) item.classList.add("you");
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = leader.rank;
    const name = document.createElement("span");
    name.className = "leader-name";
    name.textContent = leader.isYou ? `${leader.name} (you)` : leader.name;
    const score = document.createElement("span");
    score.className = "leader-score";
    score.textContent = `${leader.attempts} ${leader.attempts === 1 ? "try" : "tries"}`;
    item.append(rank, name, score);
    list.appendChild(item);
  }
}

async function loadAdmin() {
  const data = await api("/api/admin/results");
  const body = $("admin-results");
  body.replaceChildren();
  for (const row of data.results) {
    const tr = document.createElement("tr");
    for (const value of [row.name, row.email, row.status, row.attempts, `$${row.totalBonusly}`]) {
      const td = document.createElement("td");
      td.textContent = value;
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
}

function celebrate() {
  const snow = $("snow");
  snow.replaceChildren();
  for (let i = 0; i < 36; i += 1) {
    const flake = document.createElement("span");
    const size = 4 + Math.random() * 7;
    flake.className = "flake";
    flake.style.left = `${Math.random() * 100}%`;
    flake.style.width = `${size}px`;
    flake.style.height = `${size}px`;
    flake.style.animationDuration = `${4 + Math.random() * 4}s`;
    flake.style.animationDelay = `${Math.random() * 2}s`;
    snow.appendChild(flake);
  }
  $("celebration-text").textContent = `You found the holiday word in ${state.game.attempts} ${state.game.attempts === 1 ? "attempt" : "attempts"}. Your result has been recorded.`;
  show("celebration", true);
  $("close-celebration").focus();
}

$("close-celebration").addEventListener("click", () => show("celebration", false));

$("logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" });
  window.google?.accounts?.id?.disableAutoSelect();
  state.user = null;
  state.game = null;
  state.current = "";
  await renderSignIn();
});

$("reset-button").addEventListener("click", async () => {
  const email = $("reset-email").value.trim();
  if (!email || !window.confirm(`Reset the game for ${email}?`)) return;
  try {
    const data = await api("/api/admin/reset", { method: "POST", body: JSON.stringify({ email }) });
    $("reset-message").textContent = data.deleted ? `Reset ${email}.` : `No game found for ${email}.`;
    if (email.toLowerCase() === state.user.email) await startGame();
    else await Promise.all([loadLeaderboard(), loadAdmin()]);
  } catch (error) {
    $("reset-message").textContent = error.message;
  }
});

async function init() {
  try {
    state.config = await api("/api/config");
    const me = await api("/api/me");
    state.user = me.user;
    if (state.user) await startGame();
    else await renderSignIn();
  } catch (error) {
    show("signin-panel", true);
    $("signin-error").textContent = error.message;
  }
}

init();
