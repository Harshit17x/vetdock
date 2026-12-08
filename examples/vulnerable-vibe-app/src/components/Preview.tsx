// Synthetic VetDock test fixture — intentionally unsafe React HTML rendering.

export interface PreviewProps {
  userInput: string;
}

export function Preview({ userInput }: PreviewProps) {
  return (
    <section className="preview-pane">
      <h2>Live Preview</h2>
      <div dangerouslySetInnerHTML={{ __html: userInput }} />
    </section>
  );
}
