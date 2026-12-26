// The JSON events of a server-sent event stream, as OpenAI and Gemini send their answers.
export async function* sse({ body }: Response): AsyncGenerator<any> {
  const reader = body!.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  let data: string[] = [];
  try {
    for (let done = false; !done; ) {
      const chunk = await reader.read();
      done = chunk.done;
      // the blank line ends an event the server left open
      rest += done ? `${decoder.decode()}\n\n` : decoder.decode(chunk.value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop()!; // may go on in the next chunk
      for (const line of lines.map((l) => l.replace(/\r$/, ""))) {
        if (line.startsWith("data:")) data.push(line.slice(5));
        else if (!line && data.length) {
          const text = data.join("\n");
          data = [];
          if (text.trim() !== "[DONE]") yield JSON.parse(text);
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {}); // left early, the connection would stay open
  }
}

if (import.meta.env.DEV) {
  const bytes = new TextEncoder().encode(
    ': hello\r\nevent: a\r\ndata: {"t":"a 👋🏽 é"}\r\n\r\ndata: {"t":\ndata: "two lines"}\n\ndata: [DONE]\n\ndata:{"t":"last"}',
  );
  const read = async (chunks: Uint8Array[]) => {
    const body = new ReadableStream({
      start(c) {
        chunks.forEach((chunk) => c.enqueue(chunk));
        c.close();
      },
    });
    const got: string[] = [];
    for await (const event of sse(new Response(body))) got.push(event.t);
    return got.join("|");
  };
  // cut in two at every byte, so also inside an event, a line end and an emoji; then into single bytes
  const cuts = Array.from(bytes, (_, i) => [bytes.slice(0, i), bytes.slice(i)]);
  for (const chunks of [...cuts, Array.from(bytes, (b) => Uint8Array.of(b))])
    read(chunks).then((got) => console.assert(got === "a 👋🏽 é|two lines|last", "sse self-check failed", got));
}
