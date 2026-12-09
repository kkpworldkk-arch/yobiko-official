import { splitUnderline } from "@/lib/prompt-markup";

// 問題文を表示する。<u>…</u> で囲まれた下線部には、実際に下線を引く。
export function UnderlinedText({ text }: { text: string }) {
  return (
    <>
      {splitUnderline(text).map((part, index) =>
        part.underline ? (
          <span key={index} className="underline decoration-2 underline-offset-4">
            {part.text}
          </span>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}
