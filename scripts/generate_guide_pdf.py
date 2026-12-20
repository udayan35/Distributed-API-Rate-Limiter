from pathlib import Path
import re
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import inch
from reportlab.platypus import Paragraph, Preformatted, SimpleDocTemplate, Spacer

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "docs" / "rate-limiter-low-level-design-interview-guide.md"
OUTPUT = ROOT / "docs" / "rate-limiter-low-level-design-interview-guide.pdf"


def inline_markup(text: str) -> str:
    text = escape(text)
    text = re.sub(r"`([^`]+)`", r'<font name="Courier">\1</font>', text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"\[([^]]+)\]\(([^)]+)\)", r'<font color="#176b87">\1</font>', text)
    return text


def page_chrome(canvas, document):
    canvas.saveState()
    width, height = letter
    canvas.setStrokeColor(colors.HexColor("#d7e2e8"))
    canvas.line(document.leftMargin, 0.62 * inch, width - document.rightMargin, 0.62 * inch)
    canvas.setFont("Helvetica", 8)
    canvas.setFillColor(colors.HexColor("#52616b"))
    canvas.drawString(document.leftMargin, 0.42 * inch, "Rate Limiter | Low-Level Design and Interview Guide")
    canvas.drawRightString(width - document.rightMargin, 0.42 * inch, str(document.page))
    canvas.restoreState()


def build_story(markdown: str, styles):
    story = []
    paragraph_lines = []
    code_lines = []
    in_code = False

    def flush_paragraph():
        if paragraph_lines:
            story.append(Paragraph(inline_markup(" ".join(paragraph_lines)), styles["BodyTextCustom"]))
            paragraph_lines.clear()

    for line in markdown.splitlines():
        if line.strip().startswith("```"):
            flush_paragraph()
            if in_code:
                story.append(Preformatted("\n".join(code_lines), styles["CodeBlock"]))
                story.append(Spacer(1, 7))
                code_lines.clear()
            in_code = not in_code
            continue

        if in_code:
            code_lines.append(line)
            continue

        stripped = line.strip()
        if not stripped:
            flush_paragraph()
        elif stripped == "---":
            flush_paragraph()
            story.append(Spacer(1, 8))
        elif stripped.startswith("# "):
            flush_paragraph()
            story.append(Paragraph(inline_markup(stripped[2:]), styles["TitleCustom"]))
        elif stripped.startswith("## "):
            flush_paragraph()
            story.append(Paragraph(inline_markup(stripped[3:]), styles["Heading1Custom"]))
        elif stripped.startswith("### "):
            flush_paragraph()
            story.append(Paragraph(inline_markup(stripped[4:]), styles["Heading2Custom"]))
        elif re.match(r"^\d+\.\s+", stripped):
            flush_paragraph()
            match = re.match(r"^(\d+)\.\s+(.*)$", stripped)
            story.append(Paragraph(inline_markup(match.group(2)), styles["ListCustom"], bulletText=match.group(1) + "."))
        elif stripped.startswith("- "):
            flush_paragraph()
            story.append(Paragraph(inline_markup(stripped[2:]), styles["ListCustom"], bulletText="-"))
        else:
            paragraph_lines.append(stripped)

    flush_paragraph()
    return story


def main():
    markdown = SOURCE.read_text(encoding="utf-8")
    base = getSampleStyleSheet()
    styles = {
        "TitleCustom": ParagraphStyle(
            "TitleCustom", parent=base["Title"], fontName="Helvetica-Bold", fontSize=25,
            leading=31, textColor=colors.HexColor("#173b4d"), alignment=TA_LEFT,
            spaceAfter=15,
        ),
        "Heading1Custom": ParagraphStyle(
            "Heading1Custom", parent=base["Heading1"], fontName="Helvetica-Bold", fontSize=16,
            leading=20, textColor=colors.HexColor("#176b87"), spaceBefore=15, spaceAfter=7,
            keepWithNext=True,
        ),
        "Heading2Custom": ParagraphStyle(
            "Heading2Custom", parent=base["Heading2"], fontName="Helvetica-Bold", fontSize=11,
            leading=14, textColor=colors.HexColor("#173b4d"), spaceBefore=10, spaceAfter=4,
            keepWithNext=True,
        ),
        "BodyTextCustom": ParagraphStyle(
            "BodyTextCustom", parent=base["BodyText"], fontName="Helvetica", fontSize=9.5,
            leading=14, textColor=colors.HexColor("#26343b"), spaceAfter=6,
            alignment=TA_LEFT,
        ),
        "ListCustom": ParagraphStyle(
            "ListCustom", parent=base["BodyText"], fontName="Helvetica", fontSize=9.3,
            leading=13, leftIndent=18, firstLineIndent=-12, bulletIndent=2,
            textColor=colors.HexColor("#26343b"), spaceAfter=4,
        ),
        "CodeBlock": ParagraphStyle(
            "CodeBlock", fontName="Courier", fontSize=8, leading=10.5,
            backColor=colors.HexColor("#f1f5f6"), borderColor=colors.HexColor("#d7e2e8"),
            borderWidth=0.5, borderPadding=7, leftIndent=5, rightIndent=5,
            spaceBefore=3, spaceAfter=3,
        ),
    }
    document = SimpleDocTemplate(
        str(OUTPUT), pagesize=letter, rightMargin=0.72 * inch,
        leftMargin=0.72 * inch, topMargin=0.7 * inch, bottomMargin=0.82 * inch,
        title="Rate Limiter: Low-Level Design and Interview Guide",
        author="Project Guide",
    )
    document.build(build_story(markdown, styles), onFirstPage=page_chrome, onLaterPages=page_chrome)
    print(f"Generated {OUTPUT}")


if __name__ == "__main__":
    main()
