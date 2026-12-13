import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseDocument } from "yaml";
import { CONTENT_FILES, CONTENT_KEYS } from "../src/content/schema.ts";
import type { ContentKey, SchemaContext, UploadStatus } from "../src/content/schema.ts";
import { validateContent } from "../src/content/validate.ts";
import type { ContentIssue } from "../src/content/validate.ts";

const contentDir = fileURLToPath(new URL("../src/content/", import.meta.url));
const original = Object.fromEntries(CONTENT_KEYS.map((key) => [key, readFileSync(contentDir + CONTENT_FILES[key].file, "utf8")])) as Record<ContentKey, string>;
const allUploadsOk: SchemaContext = { uploadStatus: () => "ok" };

function validateWith(changes: Partial<Record<ContentKey, string>>, ctx: SchemaContext = allUploadsOk, strict = false) {
  return validateContent({ ...original, ...changes }, ctx, { strict });
}

function problemsOf(changes: Partial<Record<ContentKey, string>>, ctx: SchemaContext = allUploadsOk, strict = false): ContentIssue[] {
  const result = validateWith(changes, ctx, strict);
  assert.equal(result.ok, false, "ожидалась ошибка проверки");
  return result.ok ? [] : result.problems;
}

type YamlPath = (string | number)[];

function edited(key: ContentKey, edit: (doc: ReturnType<typeof parseDocument>) => void): Partial<Record<ContentKey, string>> {
  const doc = parseDocument(original[key]);
  edit(doc);
  return { [key]: doc.toString() };
}

const withValue = (key: ContentKey, path: YamlPath, value: unknown) => edited(key, (doc) => doc.setIn(path, value));

function assertProblem(problems: ContentIssue[], where: RegExp, message: RegExp) {
  const found = problems.some((p) => where.test(p.where) && message.test(p.message));
  assert.ok(found, `нет ожидаемой ошибки ${where} / ${message}. Получено:\n${problems.map((p) => `${p.where}: ${p.message}`).join("\n")}`);
}

describe("контент сайта", () => {
  it("текущий контент проходит проверку", () => {
    const result = validateWith({});
    assert.equal(result.ok, true, result.ok ? "" : result.problems.map((p) => `${p.where}: ${p.message}`).join("\n"));
  });

  it("пустое обязательное поле", () => {
    const problems = problemsOf(withValue("team", ["members", 0, "name", "ru"], ""));
    assertProblem(problems, /Команда → Юристы → Юрист №1 → Имя → RU · Русский/, /поле не заполнено/);
  });

  it("неверный формат телефона", () => {
    const problems = problemsOf(withValue("settings", ["phone"], "90 123 45 67"));
    assertProblem(problems, /Контакты и ссылки → Телефон/, /\+998 90 123-45-67/);
  });

  it("опечатка в названии поля", () => {
    const problems = problemsOf(
      edited("cases", (doc) => {
        doc.deleteIn(["enabled"]);
        doc.setIn(["enabld"], false);
      }),
    );
    assertProblem(problems, /^Кейсы$/, /лишнее поле «enabld»/);
  });

  it("сломанный YAML", () => {
    const problems = problemsOf({ ui: "nav: [unclosed" });
    assertProblem(problems, /Подписи интерфейса \(файл ui\.yaml, строка \d+\)/, /файл повреждён/);
  });

  it("пустой файл", () => {
    const problems = problemsOf({ faq: "" });
    assertProblem(problems, /FAQ \(файл faq\.yaml\)/, /файл пустой/);
    assert.equal(problems.filter((p) => p.file === "faq.yaml").length, 1);
  });

  it("неизвестная вставка в тексте", () => {
    const problems = problemsOf(withValue("home", ["stats", "items", 0, "caption", "ru"], "{year} практики"));
    assertProblem(problems, /Главная → Цифры/, /неизвестная вставка \{year\}/);
  });

  it("дробное число там, где нужно целое", () => {
    const problems = problemsOf(withValue("cases", ["visible"], 4.5));
    assertProblem(problems, /Кейсы → Сколько кейсов видно сразу/, /целое число/);
  });

  it("год практики в будущем", () => {
    const problems = problemsOf(withValue("settings", ["practiceSince"], new Date().getFullYear() + 1));
    assertProblem(problems, /Год начала адвокатской практики/, /в будущем/);
  });

  it("перевод без русского текста", () => {
    const problems = problemsOf(withValue("home", ["hero", "badge"], { ru: "", uz: "Bepul maslahat", en: "Free consultation" }));
    assertProblem(problems, /Главная → Первый экран → Бейдж над заголовком/, /заполните русский вариант/);
  });

  it("фото: нет файла, путь вне медиатеки, неверный регистр расширения, битый файл", () => {
    const statuses: Record<string, UploadStatus> = {
      "/uploads/test-missing.jpg": "missing",
      "/uploads/test-broken.jpg": "broken",
    };
    const ctx = { uploadStatus: (path: string): UploadStatus => statuses[path] ?? "ok" };
    const problems = problemsOf(
      { ...withValue("home", ["about", "photo"], "/uploads/test-missing.jpg"), ...withValue("team", ["members", 0, "photo"], "/uploads/test-broken.jpg") },
      ctx,
    );
    assertProblem(problems, /Главная → О нас → Фото/, /не найден в медиатеке/);
    assertProblem(problems, /Команда → Юристы → Юрист №1 .* → Фото/, /не открывается как картинка/);

    const outside = problemsOf(withValue("home", ["about", "photo"], "https://example.com/x.jpg"), { uploadStatus: () => "outside" });
    assertProblem(outside, /Главная → О нас → Фото/, /начинаться с \/uploads\//);
  });

  it("строгий режим превращает заглушки контактов в ошибки", () => {
    const placeholderPhone = withValue("settings", ["phone"], "+998 00 000-00-00");
    const relaxed = validateWith(placeholderPhone);
    assert.equal(relaxed.ok, true);
    assert.ok(relaxed.warnings.some((w) => /Телефон/.test(w.where)));
    const problems = problemsOf(placeholderPhone, allUploadsOk, true);
    assertProblem(problems, /Контакты и ссылки → Телефон/, /перед запуском сайта/);
  });
});
