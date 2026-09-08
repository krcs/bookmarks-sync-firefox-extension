document.addEventListener('DOMContentLoaded', (e) => {
    const settings = browser.storage.local.get();
    settings.then((res) => {
        const url = res.server.trim().replace(/\/+$/, "");
        document.querySelector("#server").value = url || "";
        document.querySelector("#identifier").value = res.id || "";
        document.querySelector("#token").value = res.token || "";
    });
    e.preventDefault();
});

document.querySelector("form").addEventListener("submit", (e) => {
    const server = document.querySelector("#server").value;
    const url = server.trim().replace(/\/+$/, "");
    const identifier = document.querySelector("#identifier").value;
    const token = document.querySelector("#token").value;
    browser.storage.local.set({
        server: url,
        id: identifier,
        token: token
    });
    e.preventDefault();
});
