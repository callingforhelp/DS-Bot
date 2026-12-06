import base64
import io
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unicodedata

MAX_INPUT = 20 * 1024 * 1024
MAX_PAGES = 3
MAX_IMAGE = 350_000
FIELDS = {
    "material": r"material|材料|材[质質]",
    "tolerance": r"(?:general\s+)?tolerances?|(?:一般|未注)?公差",
    "finish": r"surface\s+(?:finish|treatment|roughness)|finish|表面(?:处理|處理|粗糙度)|粗糙度",
    "quantity": r"quantity|qty\.?|数[量目]|數量",
    "revision": r"revision|rev\.?|版[本次]|版[号號]",
    "drawing_number": r"drawing\s+(?:no\.?|number)|[图圖][号號]",
    "title": r"drawing\s+title|title|[图圖]名|零件名[称稱]",
}
QUALIFIED_LABEL = (
    r"(?:minimum|maximum|min\.?|max\.?)[ \t]+(?:quantity|qty\.?)"
    r"|(?:alternate|alternative|substitute)[ \t]+material"
    r"|(?:最[小大低高])\s*(?:数[量目]|數量)"
    r"|(?:替[代换換]|代用|备选|備選)\s*(?:材料|材[质質])"
)
LABEL = re.compile(
    r"(?:"
    + f"(?P<qualified>{QUALIFIED_LABEL})|"
    + "|".join(f"(?P<{key}>{pattern})" for key, pattern in FIELDS.items())
    + r")(?![A-Za-z])(?=[ \t]*[:=]| {2,}|\t|[ \t]*$)", re.IGNORECASE
)
DELIMITER = re.compile(r"[ \t]*[:=]([ \t]*)")
LAYOUT_GAP = re.compile(r" {2,}|\t")
NOTE_PREFIX = re.compile(r"^(?:[0-9]{1,3}[.)、]|\([0-9]{1,3}\))[ \t]+")


def cell_fields(cell):
    cell = NOTE_PREFIX.sub("", cell.strip())
    matches = []
    for match in LABEL.finditer(cell):
        previous, separator, _ = matches[-1] if matches else (None, None, False)
        start = match.start()
        previous_end = previous.end() if previous else 0
        value_start = separator.end() if separator else previous_end
        if start < value_start:
            continue
        prefix = cell[previous_end:start]
        trimmed = prefix.rstrip(" \t")
        column_gap = LAYOUT_GAP.search(prefix[len(trimmed):])
        explicit = DELIMITER.match(cell, match.end())
        chinese_label = "\u3400" <= cell[start] <= "\u9fff"
        if start == 0 or (explicit and trimmed.endswith((";", "；"))):
            matches.append((match, explicit, False))
        elif column_gap and (explicit or previous is None or previous.lastgroup != "title"):
            matches.append((match, explicit, previous is None or explicit is None))
        elif previous and explicit and chinese_label and trimmed != prefix:
            matches.append((match, explicit, False))
        elif separator and explicit and chinese_label and start > value_start:
            matches.append((match, explicit, True))
    for i, (match, separator, inferred) in enumerate(matches):
        if match.lastgroup == "qualified":
            continue
        next_label = matches[i + 1] if i + 1 < len(matches) else None
        end = next_label[0].start() if next_label else len(cell)
        start = separator.end() if separator else match.end()
        value = cell[start:end].strip(" \t;；")
        if value and len(value) <= 120 and any(ch.isalnum() for ch in value):
            direct = (separator is not None and not inferred and not (next_label and next_label[2])
                      and not LAYOUT_GAP.search(separator[1]) and not LAYOUT_GAP.search(value)
                      and ":" not in value and "=" not in value)
            yield match.lastgroup, " ".join(value.split()), direct


def drawing_fields(sources):
    values = {key: {} for key in FIELDS}
    for page, source, text in sources:
        normalized = unicodedata.normalize("NFC", text).translate(str.maketrans("：＝　｜", ":= |"))
        for line in normalized.splitlines():
            for cell in line.split("|"):
                for field, value, direct in cell_fields(cell):
                    found = values[field]
                    observed = source == "pdf_text" and direct
                    previous = found.get(value)
                    if ((previous is None and len(found) < 4)
                            or (previous and (observed or (not previous[1] and source == "pdf_text")))):
                        found[value] = ({"text": value, "page": page, "source": source}, observed)
    return {
        field: {
            "status": "not_found" if not entries else
            "observed" if len(entries) == 1 and next(iter(entries.values()))[1]
            else "uncertain",
            **({"evidence": [item for item, _ in entries.values()]} if entries else {}),
        }
        for field, entries in values.items()
    }


def command(args, timeout):
    result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    if result.returncode:
        raise ValueError("Parser failed")
    return result.stdout.decode("utf-8", errors="replace")


def ocr(path):
    try:
        tsv = command(["tesseract", str(path), "stdout", "-l", "eng+chi_sim+chi_tra", "--psm", "11", "tsv"], 5)
    except (ValueError, subprocess.TimeoutExpired):
        return ""
    lines = {}
    for row in tsv.splitlines()[1:]:
        cols = row.split("\t", 11)
        if len(cols) == 12 and cols[0] == "5" and cols[11].strip():
            lines.setdefault(tuple(cols[1:5]), []).append(cols[11].strip() if float(cols[10]) >= 65 else "…")
    return "\n".join(" ".join(words) for words in lines.values() if "…" not in words)


def drawing(path, kind, temp):
    from PIL import Image, ImageOps

    Image.MAX_IMAGE_PIXELS = 24_000_000
    sources, images = [], []
    total_pages = 1
    if kind == "pdf":
        info = command(["pdfinfo", str(path)], 3)
        pages = re.search(r"^Pages:\s+(\d+)$", info, re.MULTILINE)
        if not pages or not 0 < int(pages[1]) <= 10_000:
            raise ValueError("Invalid PDF")
        total_pages = int(pages[1])
    for page in range(1, min(total_pages, MAX_PAGES) + 1):
        preview = temp / "page.png"
        if kind == "pdf":
            page_args = ["-f", str(page), "-l", str(page)]
            txt = temp / "text.txt"
            try:
                command(["pdftotext", *page_args, "-layout", str(path), str(txt)], 3)
                with txt.open("rb") as text_file:
                    sources.append((page, "pdf_text", text_file.read(48_000).decode("utf-8", errors="replace")))
            except (ValueError, subprocess.TimeoutExpired):
                pass
            try:
                command(["pdftoppm", *page_args, "-gray", "-scale-to", "2000",
                         "-singlefile", "-png", str(path), str(preview.with_suffix(""))], 4)
            except (ValueError, subprocess.TimeoutExpired):
                continue
        else:
            with Image.open(path, formats=["PNG", "JPEG"]) as original:
                if original.width * original.height > Image.MAX_IMAGE_PIXELS:
                    raise ValueError("Image too large")
                image = ImageOps.exif_transpose(original).convert("RGBA")
                gray = Image.new("RGBA", image.size, "white")
                gray.alpha_composite(image)
                gray = gray.convert("L")
                gray.thumbnail((2400, 2400))
                gray.save(preview)
        recognized = ocr(preview)
        if recognized:
            sources.append((page, "ocr", recognized[:48_000]))
        with Image.open(preview) as image:
            image.thumbnail((1600, 1600))
            buf = io.BytesIO()
            image.save(buf, format="JPEG", quality=82)
            if buf.tell() <= MAX_IMAGE:
                images.append({"page": page, "data": base64.b64encode(buf.getvalue()).decode("ascii")})
    return {
        "facts": {"pages": total_pages, "pages_attempted": min(total_pages, MAX_PAGES),
                  "pages_with_readable_text": sorted({page for page, _, text in sources if text.strip()}),
                  "fields": drawing_fields(sources)},
        "images": images,
    }


def mapped(shape, kind):
    from OCP.TopExp import TopExp
    from OCP.TopTools import TopTools_IndexedMapOfShape
    items = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(shape, kind, items)
    return items


def label_attribute(label, kind):
    from OCP.TDF import TDF_AttributeIterator

    iterator = TDF_AttributeIterator(label)
    while iterator.More():
        attribute = iterator.Value()
        if isinstance(attribute, kind):
            return attribute
        iterator.Next()
    return None


def simple_through_bores(solid):
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Circle, GeomAbs_Cylinder
    from OCP.gp import gp_Lin
    from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopoDS import TopoDS

    counts = {}
    faces = mapped(solid, TopAbs_FACE)
    # This check is deliberately incomplete; split, blind and irregular holes are not counted.
    if faces.Extent() > 2000:
        return counts
    intersector = IntCurvesFace_ShapeIntersector()
    intersector.Load(solid, 1e-7)
    for i in range(1, faces.Extent() + 1):
        face = TopoDS.Face_s(faces.FindKey(i))
        if face.Orientation() != TopAbs_REVERSED:
            continue
        surface = BRepAdaptor_Surface(face)
        if surface.GetType() != GeomAbs_Cylinder or abs(surface.LastUParameter() - surface.FirstUParameter() - math.tau) > 1e-7:
            continue
        cyl = surface.Cylinder()
        radius, axis = cyl.Radius(), gp_Lin(cyl.Axis())
        rims = []
        edges = mapped(face, TopAbs_EDGE)
        for j in range(1, edges.Extent() + 1):
            edge = BRepAdaptor_Curve(TopoDS.Edge_s(edges.FindKey(j)))
            if edge.GetType() != GeomAbs_Circle:
                continue
            ring = edge.Circle()
            if (abs(edge.LastParameter() - edge.FirstParameter() - math.tau) < 1e-7
                    and abs(radius - ring.Radius()) < 1e-7 and axis.Distance(ring.Location()) < 1e-7):
                rims.append(ring.Location())
        if len(rims) != 2 or rims[0].Distance(rims[1]) <= 1e-7:
            continue
        intersector.Perform(axis, -1e100, 1e100)
        if intersector.IsDone() and intersector.NbPnt() == 0:
            diameter = round(2 * radius, 6)
            if diameter > 0 and (diameter in counts or len(counts) < 30):
                counts[diameter] = counts.get(diameter, 0) + 1
    return counts


def step(path):
    from OCP.BRep import BRep_Builder
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPCAFControl import STEPCAFControl_Reader
    from OCP.TCollection import TCollection_ExtendedString
    from OCP.TColStd import TColStd_SequenceOfAsciiString
    from OCP.TDataStd import TDataStd_Name
    from OCP.TDF import TDF_Label, TDF_LabelSequence
    from OCP.TDocStd import TDocStd_Document
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID
    from OCP.TopoDS import TopoDS, TopoDS_Compound
    from OCP.XCAFDoc import XCAFDoc_Datum, XCAFDoc_Dimension, XCAFDoc_DocumentTool, XCAFDoc_GeomTolerance, XCAFDoc_ShapeTool

    caf = STEPCAFControl_Reader()
    caf.SetGDTMode(True)
    if caf.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError("Invalid STEP")
    reader = caf.Reader()
    length, angles, solid_angles = (TColStd_SequenceOfAsciiString() for _ in range(3))
    reader.FileUnits(length, angles, solid_angles)
    reader.SetSystemLengthUnit(1.0)
    document = TDocStd_Document(TCollection_ExtendedString("support"))
    XCAFDoc_DocumentTool.SetLengthUnit_s(document, 0.001)
    if not caf.Transfer(document):
        raise ValueError("No imported STEP geometry")
    tree = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
    roots, remaining = TDF_LabelSequence(), 60
    tree.GetFreeShapes(roots)
    if not roots.Length():
        raise ValueError("No imported STEP geometry")
    builder, shape = BRep_Builder(), TopoDS_Compound()
    builder.MakeCompound(shape)
    for i in range(1, roots.Length() + 1):
        root = XCAFDoc_ShapeTool.GetShape_s(roots.Value(i))
        if root.IsNull():
            raise ValueError("Missing STEP root")
        builder.Add(shape, root)
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(shape, box, False, False)
    if box.IsVoid() or box.IsOpen():
        raise ValueError("No finite bounds")
    solids = mapped(shape, TopAbs_SOLID)
    volumes, holes = [], {}
    if solids.Extent() <= 100:
        for i in range(1, solids.Extent() + 1):
            solid = TopoDS.Solid_s(solids.FindKey(i))
            if not BRepCheck_Analyzer(solid).IsValid():
                continue
            properties = GProp_GProps()
            BRepGProp.VolumeProperties_s(solid, properties, True)
            if math.isfinite(properties.Mass()) and properties.Mass() > 0:
                volumes.append(properties.Mass())
                for diameter, count in simple_through_bores(solid).items():
                    if diameter in holes or len(holes) < 30:
                        holes[diameter] = holes.get(diameter, 0) + count

    def children(labels, depth):
        nonlocal remaining
        result = []
        for i in range(1, labels.Length() + 1):
            if remaining <= 0 or depth >= 8:
                return result + [{"omitted": True}]
            remaining -= 1
            label = labels.Value(i)
            ref = TDF_Label()
            part = ref if XCAFDoc_ShapeTool.GetReferredShape_s(label, ref) else label
            entry = {}
            if name := label_attribute(part, TDataStd_Name):
                entry["name"] = name.Get().ToExtString()[:120]
            components = TDF_LabelSequence()
            if XCAFDoc_ShapeTool.GetComponents_s(part, components):
                entry["components"] = children(components, depth + 1)
            result.append(entry)
        return result

    pmi, annotations = {}, []
    dimensions = XCAFDoc_DocumentTool.DimTolTool_s(document.Main())
    for key, get_labels, attribute in (
        ("dimensions", dimensions.GetDimensionLabels, XCAFDoc_Dimension),
        ("geometric_tolerances", dimensions.GetGeomToleranceLabels, XCAFDoc_GeomTolerance),
        ("datums", dimensions.GetDatumLabels, XCAFDoc_Datum),
    ):
        labels = TDF_LabelSequence()
        get_labels(labels)
        pmi[key] = labels.Length()
        for i in range(1, min(12, labels.Length()) + 1):
            annotation = label_attribute(labels.Value(i), attribute)
            if not annotation:
                continue
            obj = annotation.GetObject()
            if not obj:
                continue
            if key == "datums":
                name = obj.GetName()
                annotations.append({"kind": "datum", **({"name": name.ToCString()[:120]} if name else {})})
            else:
                kind = obj.GetType().name.removeprefix("XCAFDimTolObjects_").split("_", 1)[-1]
                annotations.append({"kind": kind, "category": key})
    facts = {
        "input_length_units": [length.Value(i).ToCString()[:80] for i in range(1, min(8, length.Length()) + 1)],
        "bbox_mm": list(box.Get()),
        "face_count": mapped(shape, TopAbs_FACE).Extent(),
        "solid_count": solids.Extent(),
        "validated_volume_solids": len(volumes),
        "simple_through_bore_segments_mm": [{"diameter": d, "count": n} for d, n in sorted(holes.items())],
        "assembly": children(roots, 0),
        "transferred_pmi_counts": pmi,
        "transferred_pmi_annotations": annotations,
    }
    if volumes and len(volumes) == solids.Extent():
        facts["solid_volume_sum_mm3"] = sum(volumes)
    return {"facts": facts}


def main():
    kind = sys.argv[1]
    data = sys.stdin.buffer.read(MAX_INPUT + 1)
    if not data or len(data) > MAX_INPUT or kind not in ("step", "pdf", "image"):
        raise ValueError("Unsupported input")
    if ((kind == "step" and not data.lstrip().startswith(b"ISO-10303-21;"))
            or (kind == "pdf" and not data.startswith(b"%PDF-"))):
        raise ValueError("Invalid file signature")
    with tempfile.TemporaryDirectory() as directory:
        temp = Path(directory)
        path = temp / ("input." + kind)
        path.write_bytes(data)
        return step(path) if kind == "step" else drawing(path, kind, temp)


if __name__ == "__main__":
    # Some native readers print diagnostics (including document content) to stdout.
    with os.fdopen(os.dup(1), "w", encoding="utf-8") as result, open(os.devnull, "wb") as discard:
        os.dup2(discard.fileno(), 1)
        try:
            json.dump(main(), result, ensure_ascii=True, allow_nan=False)
        except Exception:
            sys.exit(1)
