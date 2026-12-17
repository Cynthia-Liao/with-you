const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ChannelType, Client, Events } = require("discord.js");
const { registerMessageListener } = require("../dist/discord/client");

const allowedUserId = "123456789012345678";
const cases = [
  { name: "replies in the original channel to the authorized user", reply: true },
  { name: "ignores a different user", authorId: "234567890123456789" },
  { name: "ignores bot authors even when the ID matches", bot: true },
  { name: "ignores messages other than the exact trigger", content: "!smoke extra" },
  { name: "ignores direct messages", channelType: ChannelType.DM },
];

for (const { name, reply, authorId, bot, content, channelType } of cases) {
  test(name, async (t) => {
    const client = new Client({ intents: [] });
    registerMessageListener(client, allowedUserId);
    const send = t.mock.fn(async () => {});
    const [onMessage] = client.listeners(Events.MessageCreate);

    await onMessage({
      author: { id: authorId ?? allowedUserId, bot: bot ?? false },
      content: content ?? "!smoke",
      channel: { type: channelType ?? ChannelType.GuildText, send },
    });

    const sent = send.mock.calls.map((call) => call.arguments);
    assert.deepEqual(sent, reply ? [[{ content: "Discord smoke test OK", allowedMentions: { parse: [] } }]] : []);
  });
}
