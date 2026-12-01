const { Transform } = require("node:stream");
const { StringDecoder } = require("node:string_decoder");

function parseMessages({ strict = true } = {}) {
  const decoder = new StringDecoder("utf8");
  let pending = "";

  function parseLine(line) {
    if (!line) return;
    try {
      return JSON.parse(line);
    } catch {
      if (strict) throw new Error(`Could not parse row ${line.slice(0, 50)}...`);
    }
  }

  function pushLines(stream, lines, callback) {
    try {
      for (const line of lines) {
        const message = parseLine(line);
        if (message !== undefined) stream.push(message);
      }
    } catch (error) {
      callback(error);
      return;
    }
    callback();
  }

  return new Transform({
    readableObjectMode: true,
    transform(chunk, _encoding, callback) {
      const lines = (pending + decoder.write(chunk)).split(/\r?\n/);
      pending = lines.pop();
      pushLines(this, lines, callback);
    },
    flush(callback) {
      pushLines(this, [pending + decoder.end()], callback);
    },
  });
}

module.exports = { parseMessages };
