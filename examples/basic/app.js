import { createReplay } from "@jaeseung-lee/replay-recorder";

// Every made-up value that must not reach the server contains "SECRET".

// What people entered and a server answers with. The app names it, the rest of
// its text is recorded as it is.
const privateWords = new Set();

const replay = createReplay({
  endpoint: REPLAY_ENDPOINT,
  projectKey: "demo-public-key-0001",
  shouldRecord: (url) => !url.pathname.startsWith("/private"),
  release: "example-1",
  tags: { role: "staff" },
  privateWords,
});

const $ = (selector) => document.querySelector(selector);

const screens = {
  "/": () => `
    <h1>새 주문</h1>
    <form>
      <label>받는 사람 <input name="name" placeholder="이름" /></label>
      <label>비밀번호 <input name="password" type="password" /></label>
      <label>메모 <textarea name="memo"></textarea></label>
      <div id="letter" contenteditable>SECRET-letter</div>
      <p id="preview"></p>
      <label><input type="checkbox" name="gift" value="SECRET-gift" /> 선물 포장</label>
      <button>저장</button>
      <button type="button" id="crash">오류 내기</button>
      <button type="button" id="dead">반응 없는 버튼</button>
    </form>
    <p id="result" aria-live="polite"></p>`,
  "/orders/1042": () => (privateWords.add("SECRET-customer 야마다 하나코"), `
    <h1>주문 상세</h1>
    <p title="SECRET-title" data-owner="SECRET-data">SECRET-customer 야마다 하나코</p>
    <a href="mailto:SECRET@example.com">SECRET@example.com</a>
    <p>전화 090-1234-5678</p>
    <img alt="SECRET-alt" src="/photo.svg?SECRET-photo" width="120" height="80" />
    <div style="height: 40px; background-image: url(/photo.svg?SECRET-background)"></div>
    <div id="shadow"></div>
    <iframe srcdoc="SECRET-frame" height="40"></iframe>`),
  "/private": () => `<h1>SECRET-private-heading</h1><p class="private-screen">SECRET-private</p>`,
};

function draw() {
  const screen = $("#screen");
  screen.innerHTML = (screens[location.pathname] ?? screens["/"])();

  const host = $("#shadow");
  if (host) {
    const root = host.attachShadow({ mode: "open" });
    // Text whose element cannot be asked is hidden.
    root.append("SECRET-shadow");
    setTimeout(() => root.append("SECRET-shadow-later"), 50);
    // Text and attributes that change after the first snapshot.
    setTimeout(() => {
      privateWords.add("SECRET-changed-text").add("SECRET-added");
      const line = $("#screen p");
      line.firstChild.data = "SECRET-changed-text";
      line.setAttribute("title", "SECRET-changed-title");
      line.style.background = "url(/photo.svg?SECRET-changed-style)";
      line.after(Object.assign(document.createElement("p"), { textContent: "SECRET-added" }));
    }, 50);
  }

  $("[name=memo]")?.addEventListener("input", ({ target }) => {
    $("#preview").textContent = `미리보기: ${target.value}`;
  });
  $("form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = new FormData(event.target).get("name");
    const response = await fetch(`/api/orders/77?name=${encodeURIComponent(name)}`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    const result = $("#result");
    result.className = response.ok ? "" : "failed";
    result.textContent = response.ok ? `${name} 저장했습니다` : `${name} 저장하지 못했습니다`;
  });
  $("#crash")?.addEventListener("click", () => {
    throw new TypeError(`Cannot save order for SECRET@example.com: "SECRET quoted words"`);
  });
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='/']");
  if (!link) return;
  event.preventDefault();
  history.pushState(null, "", link.href);
  draw();
});
addEventListener("popstate", draw);

function followConsent() {
  const choice = localStorage.getItem("consent");
  $("#consent").hidden = choice !== null;
  $("#withdraw").hidden = choice !== "yes";
  if (choice === "yes") replay.start();
  else replay.stop();
}
const choose = (choice) => () => {
  localStorage.setItem("consent", choice);
  followConsent();
};
$("#agree").addEventListener("click", choose("yes"));
$("#refuse").addEventListener("click", choose("no"));
$("#withdraw").addEventListener("click", choose("no"));

draw();
followConsent();
