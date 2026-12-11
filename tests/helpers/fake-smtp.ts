import { Duplex } from "node:stream";
import type { SendMailOptions, SmtpTarget } from "../../src/mail/smtp.js";

export interface FakeSmtpScript {
  /** The AUTH words of the EHLO answer; "" offers none. */
  auth?: string;
  /** False: STARTTLS is not offered. */
  starttls?: boolean;
  /** Bytes sent in the same packet as the STARTTLS answer. */
  inject?: string;
  /**
   * What to answer instead at a step: a reply, `"silent"`, `"close"` or `"error"`. Steps: greeting, EHLO, STARTTLS, AUTH,
   * USERNAME, PASSWORD, MAIL, RCPT, DATA, END (the final dot), QUIT.
   */
  at?: Record<string, string>;
  /** Sent as the greeting, exactly as given (no line end is added). */
  raw?: string;
  /** Fails the TLS upgrade. */
  failUpgrade?: boolean;
}

export interface FakeSmtp {
  /** Every line the client sent, over all sockets. */
  lines: string[];
  sockets: Duplex[];
  targets: SmtpTarget[];
  upgrades: string[];
  /** The message between DATA and the final dot, as sent. */
  message(): string;
  options: SendMailOptions;
}

/** An SMTP server in this process: scripted answers over a `Duplex`, no network. */
export function fakeSmtp(script: FakeSmtpScript = {}): FakeSmtp {
  const lines: string[] = [];
  const data: string[] = [];
  const sockets: Duplex[] = [];
  const targets: SmtpTarget[] = [];
  const upgrades: string[] = [];
  let state: "command" | "data" | "user" | "pass" = "command";

  const answer = (socket: Duplex, step: string, reply: string): void => {
    const other = script.at?.[step];
    if (other === "silent") return;
    if (other === "close") return void socket.push(null);
    if (other === "error") return void socket.destroy(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    socket.push(`${other ?? reply}\r\n`);
  };

  const ehlo = (): string => {
    const ext = ["fake.example.invalid", ...(script.starttls === false ? [] : ["STARTTLS"]), ...(script.auth === "" ? [] : [`AUTH ${script.auth ?? "PLAIN LOGIN"}`]), "SIZE 1000"];
    return ext.map((e, i) => `250${i === ext.length - 1 ? " " : "-"}${e}`).join("\r\n");
  };

  const receive = (socket: Duplex, line: string): void => {
    lines.push(line);
    if (state === "data") {
      if (line !== ".") return void data.push(line);
      state = "command";
      return answer(socket, "END", "250 accepted");
    }
    if (state === "user") {
      state = "pass";
      return answer(socket, "USERNAME", "334 UGFzc3dvcmQ6");
    }
    if (state === "pass") {
      state = "command";
      return answer(socket, "PASSWORD", "235 ok");
    }
    const word = line.split(" ")[0]!;
    if (word === "EHLO") return answer(socket, "EHLO", ehlo());
    if (word === "STARTTLS") return answer(socket, "STARTTLS", `220 go ahead${script.inject ? `\r\n${script.inject}` : ""}`);
    if (line === "AUTH LOGIN") {
      state = "user";
      return answer(socket, "AUTH", "334 VXNlcm5hbWU6");
    }
    if (word === "AUTH") return answer(socket, "AUTH", "235 ok");
    if (word === "MAIL") return answer(socket, "MAIL", "250 ok");
    if (word === "RCPT") return answer(socket, "RCPT", "250 ok");
    if (word === "DATA") {
      if (!script.at?.DATA) state = "data";
      return answer(socket, "DATA", "354 send it");
    }
    if (word === "QUIT") return answer(socket, "QUIT", "221 bye");
    socket.push("500 what\r\n");
  };

  const open = (): Duplex => {
    let buffer = "";
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        buffer += chunk.toString();
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          receive(socket, line);
        }
        done();
      },
    });
    sockets.push(socket);
    return socket;
  };

  return {
    lines,
    sockets,
    targets,
    upgrades,
    message: () => data.join("\r\n"),
    options: {
      clientName: "client.example.invalid",
      connect: async (target) => {
        targets.push(target);
        const socket = open();
        const other = script.at?.greeting;
        if (script.raw !== undefined) socket.push(script.raw);
        else if (other !== "silent") socket.push(`${other ?? "220 fake.example.invalid ready"}\r\n`);
        return socket;
      },
      startTls: async (_socket, host) => {
        upgrades.push(host);
        if (script.failUpgrade) throw Object.assign(new Error("bad certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
        return open();
      },
    },
  };
}
