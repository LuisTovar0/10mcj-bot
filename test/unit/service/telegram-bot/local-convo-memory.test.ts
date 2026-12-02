import { beforeEach, describe, it } from "mocha";
import * as assert from "node:assert/strict";

import { ConvoError, InfosForText } from "../../../../src/service/telegram-bot/interfaces/i-convo-memory.service";
import LocalConvoMemoryService from "../../../../src/service/telegram-bot/local-convo-memory.service";

describe("[Unit] Local conversation memory", () => {
  const chatId = 123;
  const otherChatId = -456;
  const text: InfosForText = { telegram: "Telegram", signal: "Signal", date: "29-02-24", descr1: "Title" };
  let service: LocalConvoMemoryService;

  beforeEach(() => {
    service = new LocalConvoMemoryService();
  });

  it("returns null from every getter for an unrecorded chat", async () => {
    assert.equal(await service.exists(chatId), false);
    assert.deepEqual(await Promise.all([
      service.wholeConvo(chatId), service.getCommand(chatId), service.getData(chatId),
      service.getTextData(chatId), service.getText(chatId), service.hasAudio(chatId),
    ]), Array(6).fill(null));
  });

  it("refuses updates to an unrecorded chat without creating it", async () => {
    const results = [
      await service.setData(chatId, { audio: false }),
      await service.setAudio(chatId, true), await service.setText(chatId, text),
    ];

    assert.deepEqual(results, Array(3).fill(false));
    assert.equal(await service.exists(chatId), false);
  });

  it("keeps conversations isolated between chats and service instances", async () => {
    await service.set(chatId, { command: "text", data: { audio: false } });
    await service.set(otherChatId, { command: "video", data: { video: { photo: "Other photo" } } });
    assert.equal(await service.setData(chatId, { audio: true, text }), true);

    assert.equal(await service.getCommand(chatId), "text");
    assert.deepEqual(await service.wholeConvo(chatId), { command: "text", data: { audio: true, text } });
    assert.deepEqual(await service.wholeConvo(otherChatId), {
      command: "video", data: { video: { photo: "Other photo" } },
    });
    assert.equal(await new LocalConvoMemoryService().exists(chatId), false);
  });

  it("replaces the previous command and data when a conversation restarts", async () => {
    await service.set(chatId, { command: "text", data: { audio: true, text } });
    await service.set(chatId, { command: "video", data: { video: {} } });

    assert.deepEqual(await service.wholeConvo(chatId), { command: "video", data: { video: {} } });
    assert.equal(await service.getText(chatId), undefined);
  });

  it("deletes only the selected chat and tolerates repeated deletion", async () => {
    await service.set(chatId, { command: "text", data: { audio: false } });
    await service.set(otherChatId, { command: "video", data: { video: {} } });
    await service.delete(chatId);
    await service.delete(chatId);

    assert.equal(await service.exists(chatId), false);
    assert.equal(await service.getData(chatId), null);
    assert.equal(await service.exists(otherChatId), true);
  });

  it("updates text and audio without losing other conversation fields", async () => {
    await service.set(chatId, { command: "text", data: { audio: false } });
    assert.equal(await service.getText(chatId), undefined);
    assert.equal(await service.hasAudio(chatId), false);

    assert.equal(await service.setText(chatId, text), true);
    assert.equal(await service.setAudio(chatId, true), true);
    assert.deepEqual(await service.getText(chatId), text);
    assert.deepEqual(await service.getTextData(chatId), { audio: true, text });

    assert.equal(await service.setAudio(chatId, false), true);
    assert.equal(await service.hasAudio(chatId), false);
    assert.deepEqual(await service.getText(chatId), text);
    assert.equal(await service.getCommand(chatId), "text");
  });

  it("does not apply text updates to a video conversation", async () => {
    await service.set(chatId, { command: "video", data: { video: { photo: "Photo" } } });

    assert.equal(await service.getTextData(chatId), undefined);
    assert.equal(await service.getText(chatId), undefined);
    assert.equal(await service.hasAudio(chatId), undefined);
    assert.equal(await service.setText(chatId, text), false);
    assert.equal(await service.setAudio(chatId, true), false);
    assert.deepEqual(await service.getData(chatId), { video: { photo: "Photo" } });
  });

  it("clears only the affected conversation when creating a ConvoError", async () => {
    await service.set(chatId, { command: "text", data: { audio: false } });
    await service.set(otherChatId, { command: "video", data: { video: {} } });

    const error = await ConvoError.new(service, chatId, "reading text");

    assert.ok(error instanceof Error);
    assert.equal(error.name, "ConvoError");
    assert.match(error.message, /\(reading text\)/);
    assert.equal(await service.exists(chatId), false);
    assert.equal(await service.exists(otherChatId), true);
  });
});
