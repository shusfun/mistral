import { useEffect, useRef, useState } from "preact/hooks";

export function PdfCanvasPreview({
  pdfDoc,
  pageNumber,
}: {
  pdfDoc: any;
  pageNumber: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(
    typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || visible || typeof IntersectionObserver === "undefined") return;
    // Defer PDF canvas rasterization until page enters the viewport (E-14).
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || !pdfDoc) return;
    let cancelled = false;
    let renderTask: any = null;
    void (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled || !canvasRef.current) return;
        const viewport = page.getViewport({ scale: 1.15 });
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        renderTask = page.render({ canvasContext: ctx, viewport });
        await renderTask.promise;
      } catch {
        // ignore cancelled render
      }
    })();
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel?.();
      } catch {
        // ignore cancel error
      }
    };
  }, [pdfDoc, pageNumber, visible]);

  return <canvas ref={canvasRef} class="pdf-canvas" />;
}
