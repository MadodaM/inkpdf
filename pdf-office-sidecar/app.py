import io
import os
import tempfile
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import Response
from pdf2docx import Converter
from pypdf import PdfReader
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches, Pt

app = FastAPI(title="InkPDF PDF-to-Office Sidecar")
EXPECTED_KEY = os.getenv("SIDECAR_API_KEY", "").strip()

MIME_MAP = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


def check_auth(authorization: str | None) -> None:
    if not EXPECTED_KEY:
        return
    if authorization != f"Bearer {EXPECTED_KEY}":
        raise HTTPException(status_code=401, detail="Unauthorized")


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/convert/pdf-to-office")
async def convert_pdf_to_office(
    file: UploadFile = File(...),
    targetFormat: str = Form("docx"),
    authorization: str | None = Header(default=None),
):
    check_auth(authorization)

    fmt = targetFormat.lower().lstrip(".")
    if fmt not in MIME_MAP:
        raise HTTPException(status_code=400, detail="Unsupported targetFormat")

    pdf_bytes = await file.read()
    if not pdf_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="Input is not a valid PDF")

    with tempfile.TemporaryDirectory() as tmpdir:
        in_pdf = os.path.join(tmpdir, "input.pdf")
        out_path = os.path.join(tmpdir, f"output.{fmt}")
        with open(in_pdf, "wb") as f:
            f.write(pdf_bytes)

        if fmt == "docx":
            cv = Converter(in_pdf)
            try:
                cv.convert(out_path)
            finally:
                cv.close()
        elif fmt == "xlsx":
            reader = PdfReader(in_pdf)
            wb = Workbook()
            ws = wb.active
            ws.title = "Extracted"
            for idx, page in enumerate(reader.pages, start=1):
                lines = (page.extract_text() or "").splitlines()
                ws.append([f"Page {idx}"])
                for line in lines:
                    ws.append([line])
            wb.save(out_path)
        elif fmt == "pptx":
            reader = PdfReader(in_pdf)
            prs = Presentation()
            blank_layout = prs.slide_layouts[6]
            for page in reader.pages:
                slide = prs.slides.add_slide(blank_layout)
                box = slide.shapes.add_textbox(Inches(0.6), Inches(0.6), Inches(8.8), Inches(6.2))
                tf = box.text_frame
                tf.word_wrap = True
                p = tf.paragraphs[0]
                p.text = (page.extract_text() or "").strip() or "(No extractable text)"
                p.font.size = Pt(12)
            prs.save(out_path)

        with open(out_path, "rb") as f:
            out_bytes = f.read()

    # TempDirectory cleans up input.pdf and output.* immediately on exit
    if not out_bytes.startswith(b"PK"):
        raise HTTPException(status_code=502, detail="Sidecar produced non-OOXML output")

    base_name = (file.filename or "converted").rsplit(".", 1)[0]
    return Response(
        content=out_bytes,
        media_type=MIME_MAP[fmt],
        headers={
            "Content-Disposition": f'attachment; filename="{base_name}.{fmt}"',
            "X-Content-Type-Options": "nosniff",
        },
    )