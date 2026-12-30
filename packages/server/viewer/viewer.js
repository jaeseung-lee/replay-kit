import { Player } from "/player.js";

const $ = (id) => document.getElementById(id);
const TOKEN = "replay-kit:token";

let sessions = [];
let dates = [];
/** The session or the report's date that is open. */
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

function close(text) {
  player?.$destroy();
  player = current = undefined;
  $("replay").hidden = $("report").hidden = true;
  showNotice(text);
}

const viewed = () => $("views").querySelector("[aria-pressed=true]").value;

function show(view) {
  for (const button of $("views").children)
    button.setAttribute("aria-pressed", String(button.value === view));
  $("sessions").hidden = $("filter").hidden = view !== "sessions";
  $("reports").hidden = view !== "reports";
}

async function open() {
  const projects = await api("");
  $("project").replaceChildren(...projects.map((id) => new Option(id, id)));
  $("login").hidden = true;
  $("app").hidden = false;
  await followLink();
}

/** `#project=…&session=…&at=…` or `#project=…&report=2026-12-24`, or neither. */
async function followLink() {
  const link = new URLSearchParams(location.hash.slice(1));
  if (link.has("project")) $("project").value = link.get("project");
  if (!$("project").value) $("project").selectedIndex = 0;
  if (link.has("report")) show("reports");
  if (link.has("session")) show("sessions");
  await load();
  if (link.has("report")) await openReport(link.get("report"));
  if (!link.has("session")) return;
  const session = sessions.find((item) => item.session === link.get("session"));
  if (session) await play(session, Number(link.get("at")));
  else showNotice("링크의 세션이 없습니다. 보관 기간이 지났거나 지워졌습니다.");
}

async function load() {
  close("불러오는 중입니다.");
  const project = $("project").value;
  [sessions, dates] = await Promise.all([
    api(`/${project}/sessions`),
    api(`/${project}/reports`),
  ]);
  drawSessions();
  drawDates();
  choose();
}

function choose() {
  if (viewed() === "reports") return close("목록에서 날짜를 고르세요.");
  close(
    sessions.length
      ? "목록에서 세션을 고르세요."
      : "아직 저장된 세션이 없습니다. 세션은 사용이 끝나고 조금 뒤에 나타납니다.",
  );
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

async function play(session, at) {
  close("불러오는 중입니다.");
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
      insertStyleRules: EMPTY_BOXES,
      mouseTail: MOUSE_TAIL,
    },
  });
  drawMoments(events);
  drawFacts(session);
  if (at) player.goto(Math.max(0, at - events[0].timestamp - BEFORE_MS), false);
}

// Pictures and videos are recorded as empty boxes. A browser would draw a broken
// picture and a video's buttons there, as if the page itself were broken.
const EMPTY_BOXES = [
  `img { content: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"); }`,
  "img, video, audio, canvas, iframe, object, embed { background: #8883; }",
  "video::-webkit-media-controls, audio::-webkit-media-controls { display: none !important; }",
];

// Long enough to see where the mouse came from. The player's own is gone in half
// a second, and thin once a wide page is scaled down.
const MOUSE_TAIL = { duration: 2500, lineWidth: 6, strokeStyle: "#e5484d" };

// Early enough to see what led to it.
const BEFORE_MS = 1000;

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
      button.addEventListener("click", () =>
        player.goto(Math.max(0, timestamp - start - BEFORE_MS), false),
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

const day = (date) =>
  new Date(date).toLocaleDateString("ko-KR", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    weekday: "short",
  });

function drawDates() {
  // The days without a filed report yet.
  const [last] = dates;
  const open = [0, 1]
    .map((ago) => new Date(Date.now() - ago * 86_400_000).toLocaleDateString("sv"))
    .filter((date) => !last || date > last);
  $("reports").replaceChildren(
    ...[...open, ...dates].map((date) => {
      const button = element("button");
      button.type = "button";
      button.setAttribute("aria-current", String(date === current));
      button.append(
        element("span", day(date)),
        element("span", open.includes(date) ? "지금까지" : "완료", "quiet"),
      );
      button.addEventListener("click", () => guard(() => openReport(date)));
      const item = element("li");
      item.append(button);
      return item;
    }),
  );
}

async function openReport(date) {
  close("불러오는 중입니다.");
  current = date;
  drawDates();
  const report = await api(`/${$("project").value}/reports/${date}`);
  if (current !== date) return;
  showNotice("");
  $("report").hidden = false;
  $("report").replaceChildren(
    element("h2", `${day(report.date)} 보고서`),
    element("p", summaryOf(report)),
    element("h3", "문제"),
    ...(report.problems.length
      ? report.problems.map((problem) => problemOf(problem, report.date))
      : [element("p", "찾은 문제가 없습니다.", "quiet")]),
    ...(report.moreProblems ? [element("p", `그 밖에 ${report.moreProblems}개가 더 있습니다.`)] : []),
    element("h3", "화면"),
    tableOf(
      ["화면", "방문", "세션", "머문 시간", "여기서 끝남", "입력하다 끝남"],
      report.screens.map((screen) => [
        pathOf(screen.url),
        screen.visits,
        screen.sessions,
        clock(screen.seconds * 1000),
        screen.exits,
        screen.exitsTyping,
      ]),
    ),
    element("h3", "이동"),
    tableOf(
      ["어디에서", "어디로", "횟수"],
      report.moves.map(({ from, to, count }) => [pathOf(from), pathOf(to), count]),
    ),
  );
}

function summaryOf({ finished, sessions, problems, date, unread, incomplete }) {
  const isNew = problems.filter(({ firstSeen }) => firstSeen === date).length;
  return [
    !finished && "아직 끝나지 않은 날이라 지금까지의 기록만 있습니다.",
    `세션 ${sessions}개, 문제 ${problems.length}개(새 문제 ${isNew}개).`,
    unread && `${unread}개 세션은 읽지 못했습니다.`,
    incomplete && `${incomplete}개 세션은 일부 기록이 도착하지 않았습니다.`,
  ]
    .filter(Boolean)
    .join(" ");
}

const LEVELS = { 3: "심각", 2: "주의", 1: "참고" };
const KINDS = {
  error: "오류",
  request: "실패한 요청",
  slow: "10초 넘게 걸린 요청",
  rage: "반응 없는 곳을 반복해서 누름",
  dead: "눌러도 반응 없는 버튼",
};
const STEPS = { page: "화면", click: "클릭", input: "입력", request: "요청", error: "오류" };

function problemOf({ kind, level, what, count, sessions: n, firstSeen, moments }, date) {
  const made = element("section", undefined, "found");
  made.append(
    element("p", `${LEVELS[level]} · ${KINDS[kind]}`, level > 1 ? "problem" : "quiet"),
    element("p", what, "what"),
    element(
      "p",
      `세션 ${n}개에서 ${count}번 · ${firstSeen === date ? "새 문제" : `${day(firstSeen)}부터`}`,
      "quiet",
    ),
    ...moments.map((moment) => {
      const box = element("details");
      const trail = element("ol");
      trail.append(
        ...moment.trail.map(({ at, did, on }) => {
          const item = element("li");
          item.append(element("time", clockOf(at)), `${STEPS[did]} ${on}`);
          return item;
        }),
      );
      const button = element("button", "이 순간 재생");
      button.type = "button";
      button.addEventListener("click", () => guard(() => playMoment(moment)));
      box.append(
        element("summary", `${clockOf(moment.at)} ${pathOf(moment.screen)}`),
        trail,
        ...(moment.code.length ? [element("pre", moment.code.join("\n"))] : []),
        button,
      );
      return box;
    }),
  );
  return made;
}

const clockOf = (at) => new Date(at).toLocaleTimeString("ko-KR");

async function playMoment({ session, at }) {
  const found = sessions.find((item) => item.session === session);
  if (!found) throw new Error("이 세션은 지워졌습니다.");
  show("sessions");
  await play(found, at);
}

function tableOf(names, rows) {
  if (!rows.length) return element("p", "기록이 없습니다.", "quiet");
  const table = element("table");
  const row = (cells, tag) => {
    const made = element("tr");
    made.append(...cells.map((cell) => element(tag, cell)));
    return made;
  };
  const [head, body] = [element("thead"), element("tbody")];
  head.append(row(names, "th"));
  body.append(...rows.map((cells) => row(cells, "td")));
  table.append(head, body);
  const box = element("div", undefined, "table");
  box.append(table);
  return box;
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
$("project").addEventListener("change", () => guard(load));
$("refresh").addEventListener("click", () => guard(load));
$("views").addEventListener("click", ({ target }) => {
  if (!target.value) return;
  show(target.value);
  choose();
  drawSessions();
  drawDates();
});
addEventListener("hashchange", () => $("app").hidden || guard(followLink));
$("only-problems").addEventListener("change", drawSessions);
$("delete").addEventListener("click", () => {
  const session = current;
  if (!confirm("이 세션을 삭제할까요? 되돌릴 수 없습니다.")) return;
  void guard(async () => {
    await api(`/${session.project}/sessions/${session.session}`, { method: "DELETE" });
    await load();
  });
});

if (sessionStorage.getItem(TOKEN)) void guard(open);
