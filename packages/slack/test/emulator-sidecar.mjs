import { createInterface } from "node:readline";
import { SlackMock } from "@desplega.ai/slack-mock";

const options = JSON.parse(process.argv[2]);
const slack = await SlackMock.start({
  host: "127.0.0.1",
  port: 0,
  echoBotMessages: false,
  ...(options.eventsUrl ? { httpDelivery: options } : {}),
});
const channel = slack.addChannel({ name: "channels-test", withBot: true });
const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
send({ apiUrl: slack.apiUrl.replace(/\/$/, ""), bot: slack.bot, channel: channel.id });

const actions = {
  post: (text) => slack.postMessage({ channel: channel.id, text }),
  thread: (ts) => slack.thread(channel.id, ts),
  fault: (method) => slack.injectFault({ method, error: "ratelimited" }),
  deliveries: () => slack.deliveries(),
  statuses: () => slack.apiCalls("agents.sessions.setStatus").map(({ args }) => args),
};

try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { action, arg } = JSON.parse(line);
    try {
      send({ value: await actions[action](arg) });
    } catch (error) {
      send({ error: String(error) });
    }
  }
} finally {
  await slack.stop();
}
