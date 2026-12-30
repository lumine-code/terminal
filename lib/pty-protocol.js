const { Transform } = require("node:stream");
const { StringDecoder } = require("node:string_decoder");

function parseMessages({ strict = true } = {}) {
  const decoder = new StringDecoder("utf8");
  // A large paste or redraw can span hundreds of pipe reads. Scan each
  // decoded chunk once and join fragments only when the row is complete.
  const fragments = [];

  function parseLine(line) {
    if (!line) return;
    try {
      return JSON.parse(line);
    } catch {
      if (strict) throw new Error(`Could not parse row ${line.slice(0, 50)}...`);
    }
  }

  function pushLine(stream, tail, terminated) {
    let line = tail;
    if (fragments.length) {
      fragments.push(tail);
      line = fragments.join("");
      fragments.length = 0;
    }
    if (terminated && line.endsWith("\r")) line = line.slice(0, -1);
    const message = parseLine(line);
    if (message !== undefined) stream.push(message);
  }

  return new Transform({
    readableObjectMode: true,
    transform(chunk, _encoding, callback) {
      const text = decoder.write(chunk);
      try {
        let start = 0;
        for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
          pushLine(this, text.slice(start, end), true);
          start = end + 1;
        }
        if (start < text.length) fragments.push(text.slice(start));
      } catch (error) {
        callback(error);
        return;
      }
      callback();
    },
    flush(callback) {
      try {
        pushLine(this, decoder.end(), false);
      } catch (error) {
        callback(error);
        return;
      }
      callback();
    },
  });
}

module.exports = { parseMessages };
