import {createClient, submissionIntent} from "./client.mjs";

const api = createClient(import.meta.url, fetch, () => document.cookie);
const intent = submissionIntent(sessionStorage, new URL("./", import.meta.url).pathname, () => crypto.randomUUID());
const form = document.querySelector("#run-form");
const submit = form.querySelector("[type=submit]");
const formStatus = document.querySelector("#form-status");
const historyStatus = document.querySelector("#history-status");
const newAttempt = document.querySelector("#new-attempt");
const states = {awaiting_inputs: "等待补传原文件", awaiting_dictionary: "等待字段字典", awaiting_resume: "等待继续", queued: "排队中", running: "正在制作", succeeded: "已完成", failed: "失败", cancelled: "已取消"};
const files = {report: "日报", exceptions: "异常清单", manifest: "制作记录"};
let timer;
let refreshNumber = 0;
let linkedRun = location.hash.startsWith("#run-") ? location.hash.slice(1) : "";

async function download(job, kind, button, status) {
  button.disabled = true;
  try {
    status.textContent = "正在申请下载…";
    const response = await api.download(job.job_id, kind);
    const filename = response.headers.get("content-disposition")?.match(/filename\*=UTF-8''([^;]+)/i);
    const name = filename ? decodeURIComponent(filename[1]) : files[kind] + (kind === "manifest" ? ".json" : ".xlsx");
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    status.textContent = "文件已交给浏览器下载。";
  } catch (error) {
    status.textContent = error.code === "P1_FILE_TOO_LARGE_FOR_CORE" ? "文件超过平台交付上限，原文件已保留。" : error.message;
  } finally {
    button.disabled = false;
  }
}

function renderJob(job) {
  const row = document.createElement("article");
  row.id = "run-" + job.job_id;
  const title = document.createElement("strong");
  title.textContent = job.report_date + " · " + (states[job.state] || job.state);
  row.append(title);
  const detail = document.createElement("p");
  detail.className = "history-id";
  detail.textContent = job.job_id;
  row.append(detail);
  const duration = document.createElement("p");
  const seconds = value => Number.isFinite(value) && value >= 0 ? (value / 1000).toLocaleString("zh-CN", {maximumFractionDigits:3}) + " 秒" : "暂无耗时数据";
  duration.textContent = "执行耗时：" + seconds(job.timing?.executionMs) + "；交付用时：" + seconds(job.timing?.deliveryMs);
  row.append(duration);
  if (job.dictionary?.catalog_version) {
    const info = document.createElement("p");
    info.textContent = "字典版本 " + job.dictionary.catalog_version + " · SHA256 " + job.dictionary.catalog_sha256;
    row.append(info);
  }
  if (["awaiting_inputs", "awaiting_dictionary", "awaiting_resume"].includes(job.state)) {
    const reason = document.createElement("p");
    reason.textContent = job.error || (job.state === "awaiting_dictionary" ? "正在核对字段字典" : "原文件已保留，可以继续原任务。");
    const retry = document.createElement("button");
    retry.textContent = "继续原任务";
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      try {
        if (job.state === "awaiting_dictionary") await api.resumeDictionary(job.job_id);
        else await api.resume(job.job_id);
        await refresh();
      }
      catch (error) { reason.textContent = error.message; retry.disabled = false; }
    });
    row.append(reason, retry);
  }
  for (const issue of job.issues || []) {
    const text = document.createElement("p");
    text.textContent = issue.message;
    row.append(text);
  }
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  for (const [kind, label] of Object.entries(files)) {
    if (!Object.hasOwn(job.downloads || {}, kind)) continue;
    const button = document.createElement("button");
    button.className = "quiet-button";
    button.textContent = "下载" + label;
    button.addEventListener("click", () => download(job, kind, button, status));
    row.append(button);
  }
  row.append(status);
  return row;
}

async function refresh() {
  const number = ++refreshNumber;
  clearTimeout(timer);
  try {
    const jobs = await api.list();
    if (number !== refreshNumber) return;
    document.querySelector("#jobs").replaceChildren(...jobs.map(renderJob));
    if (linkedRun) {
      const linked = document.getElementById(linkedRun);
      if (linked) { linked.tabIndex = -1; linked.focus(); }
      linkedRun = "";
    }
    historyStatus.textContent = jobs.length ? "" : "暂无单日制表任务";
    if (jobs.some(job => ["queued", "running", "validating"].includes(job.state))) {
      timer = setTimeout(refresh, 3000);
    }
  } catch (error) {
    if (number !== refreshNumber) return;
    document.querySelector("#jobs").replaceChildren();
    historyStatus.textContent = error.message;
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (submit.disabled) return;
  if (form.elements.inputs.files.length !== 4) {
    formStatus.textContent = "请选择四份后台导出文件。";
    return;
  }
  submit.disabled = true;
  newAttempt.hidden = true;
  formStatus.textContent = "正在提交…";
  try {
    const job = await api.submit(new FormData(form), intent.get());
    intent.clear();
    form.reset();
    formStatus.textContent = "已创建任务 " + job.job_id;
    await refresh();
  } catch (error) {
    formStatus.textContent = error.status === 409
      ? error.message + "。如需另建任务，请先核对最近任务，再使用新提交编号。"
      : error.message + "。再次提交将沿用本次编号。";
    newAttempt.hidden = error.status !== 409;
  } finally {
    submit.disabled = false;
  }
});
newAttempt.addEventListener("click", () => {
  intent.clear();
  newAttempt.hidden = true;
  formStatus.textContent = "下次提交将使用新编号。";
});
document.querySelector("#refresh").addEventListener("click", refresh);
submit.disabled = false;
refresh();
