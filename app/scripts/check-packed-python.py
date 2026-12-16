import json
import os
from pathlib import Path
import subprocess
import sys

from docx import Document
from openpyxl import Workbook, load_workbook
from PIL import Image


output = Path(sys.argv[1])
workbook = Workbook()
workbook.active['A1'] = 42
workbook.save(output / 'check.xlsx')
loaded = load_workbook(output / 'check.xlsx', read_only=True)
assert loaded.active['A1'].value == 42
loaded.close()

document = Document()
document.add_paragraph('packaged Python check')
document.save(output / 'check.docx')
assert Document(output / 'check.docx').paragraphs[0].text == 'packaged Python check'

with Image.new('RGB', (4, 4), (1, 2, 3)) as image:
    image.resize((2, 2)).save(output / 'check.png')
with Image.open(output / 'check.png') as image:
    assert image.size == (2, 2) and image.getpixel((0, 0)) == (1, 2, 3)

child = subprocess.check_output([
    sys.executable, '-I', '-S', '-c',
    'import sqlite3, sys; assert sqlite3.connect(\":memory:\").execute(\"select 42\").fetchone() == (42,); '
    'assert sys.flags.isolated and sys.flags.no_site; print(sys.dont_write_bytecode)',
], env={'PATH': '/usr/bin:/bin', 'HOME': os.environ['HOME']}, text=True, timeout=20)
print(json.dumps({
    'version': sys.version.split()[0],
    'executable': sys.executable,
    'isolated': bool(sys.flags.isolated),
    'parent': sys.dont_write_bytecode,
    'child': child.strip() == 'True',
}))
