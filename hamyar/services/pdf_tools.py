from pypdf import PdfWriter, PdfReader
from pdf2image import convert_from_path
import os

def merge_pdfs(pdf_paths, output_path):
    """ادغام چند PDF"""
    writer = PdfWriter()
    for path in pdf_paths:
        reader = PdfReader(path)
        for page in reader.pages:
            writer.add_page(page)
    with open(output_path, "wb") as f:
        writer.write(f)
    return output_path

def pdf_to_images(pdf_path, output_dir):
    """تبدیل PDF به عکس (خروجی لیستی از مسیرها)"""
    images = convert_from_path(pdf_path, dpi=150)
    paths = []
    for i, img in enumerate(images):
        path = os.path.join(output_dir, f"page_{i}.jpg")
        img.save(path, "JPEG")
        paths.append(path)
    return paths
