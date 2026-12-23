import { Player } from "/player.js";

const $ = (id) => document.getElementById(id);
const TOKEN = "replay-kit:token";

let sessions = [];
let current;
let player;

async function api(path, init = {}) {
  const response = await fetch(`/v1/projects${path}`, {
    ...init,
    headers: { authorization: `Bearer ${sessionStorage.getItem(TOKEN)}` },
  });
  if (response.status === 401) {
    sessionStorage.removeItem(TOKEN);
    $("app").hidden = true;
    $("login").hidden = false;
    throw new Error("토큰이 맞지 않습니다.");
  }
  if (!response.ok) throw new Error(`불러오지 못했습니다. (${response.status})`);
  return response.status === 204 ? null : response.json();
}

function element(tag, text, className) {
  const made = document.createElement(tag);
  if (text !== undefined) made.textContent = text;
  if (className) made.className = className;
  return made;
}

const clock = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
const pathOf = (url) => URL.parse(url)?.pathname ?? url;
const problems = (session) => session.errors + session.failedRequests;

function showNotice(text) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
}

function closeReplay(text) {
  player?.$destroy();
  player = current = undefined;
  $("replay").hidden = true;
  showNotice(text);
}

async function open() {
  const projects = await api("");
  $("project").replaceChildren(...projects.map((id) => new Option(id, id)));
  $("login").hidden = true;
  $("app").hidden = false;
  await loadSessions();
}

async function loadSessions() {
  closeReplay("불러오는 중입니다.");
  sessions = await api(`/${$("project").value}/sessions`);
  showNotice(
    sessions.length
      ? "목록에서 세션을 고르세요."
      : "아직 저장된 세션이 없습니다. 세션은 사용이 끝나고 조금 뒤에 나타납니다.",
  );
  drawSessions();
}

function drawSessions() {
  const shown = $("only-problems").checked ? sessions.filter(problems) : sessions;
  $("sessions").replaceChildren(
    ...shown.map((session) => {
      const button = element("button");
      button.type = "button";
      button.setAttribute("aria-current", String(session === current));
      const pages = session.pages.map(({ url }) => pathOf(url));
      button.append(
        element("span", new Date(session.startedAt).toLocaleString("ko-KR")),
        element("span", pages.join(" → ") || "(화면 기록 없음)", "quiet"),
        element(
          "span",
          `${clock(session.endedAt - session.startedAt)} · 클릭 ${session.clicks}`,
          "quiet",
        ),
      );
      if (problems(session))
        button.append(
          element(
            "span",
            `오류 ${session.errors} · 실패한 요청 ${session.failedRequests}`,
            "problem",
          ),
        );
      button.addEventListener("click", () => guard(() => play(session)));
      const item = element("li");
      item.append(button);
      return item;
    }),
  );
}

async function play(session) {
  closeReplay("불러오는 중입니다.");
  current = session;
  drawSessions();
  const events = await api(`/${session.project}/sessions/${session.session}`);
  // Another session was picked while this one was loading.
  if (current !== session) return;
  if (!events.some(({ type }) => type === 2))
    return showNotice("화면 기록이 도착하지 않아 재생할 수 없습니다.");
  showNotice("");
  $("replay").hidden = false;
  const width = $("player").clientWidth;
  $("player").replaceChildren();
  player = new Player({
    target: $("player"),
    props: {
      events,
      width,
      height: Math.max(320, Math.min(Math.round(width * 0.62), innerHeight - 200)),
      autoPlay: false,
      skipInactive: true,
    },
  });
  drawMoments(events);
  drawFacts(session);
}

const MOMENTS = {
  page: ({ url }) => [`화면 ${pathOf(String(url))}`],
  error: ({ name, message, frames }) => [
    [name, message || "(내용 없음)"].filter(Boolean).join(": ") +
      (frames?.[0] ? ` (${pathOf(String(frames[0].file))}:${frames[0].line})` : ""),
    "problem",
  ],
  request: ({ method, url, status, ms }) => [
    `${method} ${pathOf(String(url))} → ${status || "응답 없음"} (${ms}ms)`,
    "problem",
  ],
};

function drawMoments(events) {
  const start = events[0].timestamp;
  const items = events
    .filter(({ type, data }) => type === 5 && Object.hasOwn(MOMENTS, data.tag))
    .map(({ timestamp, data }) => {
      const [text, className] = MOMENTS[data.tag](data.payload ?? {});
      const button = element("button", undefined, className);
      button.type = "button";
      button.append(element("time", clock(timestamp - start)), text);
      // A second early, to see what led to it.
      button.addEventListener("click", () =>
        player.goto(Math.max(0, timestamp - start - 1000), false),
      );
      const item = element("li");
      item.append(button);
      return item;
    });
  $("moments").replaceChildren(...items);
}

function drawFacts(session) {
  const facts = {
    버전: session.release,
    ...session.tags,
    브라우저: session.userAgent,
    세션: session.session,
    "빠진 기록": session.missingChunks && `${session.missingChunks}개 (화면이 다를 수 있음)`,
  };
  $("facts").replaceChildren(
    ...Object.entries(facts)
      .filter(([, value]) => value)
      .flatMap(([name, value]) => [element("dt", name), element("dd", value)]),
  );
}

async function guard(action) {
  try {
    await action();
  } catch (error) {
    $("login-error").textContent = $("app").hidden ? error.message : "";
    showNotice(error.message);
  }
}

$("login").addEventListener("submit", (event) => {
  event.preventDefault();
  sessionStorage.setItem(TOKEN, $("token").value);
  $("token").value = "";
  void guard(open);
});
$("project").addEventListener("change", () => guard(loadSessions));
$("refresh").addEventListener("click", () => guard(loadSessions));
$("only-problems").addEventListener("change", drawSessions);
$("delete").addEventListener("click", () => {
  const session = current;
  if (!confirm("이 세션을 삭제할까요? 되돌릴 수 없습니다.")) return;
  void guard(async () => {
    await api(`/${session.project}/sessions/${session.session}`, { method: "DELETE" });
    await loadSessions();
  });
});

if (sessionStorage.getItem(TOKEN)) void guard(open);
