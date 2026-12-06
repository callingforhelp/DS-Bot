import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
from OCP.Interface import Interface_Static
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDataStd import TDataStd_Name
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDimTolObjects import XCAFDimTolObjects_DimensionObject, XCAFDimTolObjects_DimensionType_Size_Diameter
from OCP.XCAFDoc import XCAFDoc_Dimension, XCAFDoc_DocumentTool
from PIL import Image, ImageDraw

sys.path.insert(0, "/")
from worker import drawing_fields


def vector_pdf(text, pages=1):
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               f"<< /Type /Pages /Count {pages} /Kids [{' '.join(f'{i + 4} 0 R' for i in range(pages))}] >>".encode(),
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    stream_number = pages + 4
    for _ in range(pages):
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents {stream_number} 0 R >>".encode())
    stream = f"BT /F1 24 Tf 72 700 Td ({text}) Tj ET".encode()
    objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
    result = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(result))
        result += f"{i} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref = len(result)
    result += f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode()
    result += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    return result + f"trailer\n<< /Size {len(offsets) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()


class Extraction(unittest.TestCase):
    def run_worker(self, kind, data, success=True):
        run = subprocess.run([sys.executable, "/worker.py", kind], input=data, capture_output=True, timeout=25)
        self.assertEqual(run.returncode, 0 if success else 1, run.stderr.decode())
        return json.loads(run.stdout) if success else None

    def test_exact_geometry_and_hole_limit(self):
        box = BRepPrimAPI_MakeBox(80, 50, 10).Shape()
        for depth, through in [(12, True), (4, False)]:
            with self.subTest(depth=depth), tempfile.TemporaryDirectory() as directory:
                axis = gp_Ax2(gp_Pnt(30, 20, -1), gp_Dir(0, 0, 1))
                drill = BRepPrimAPI_MakeCylinder(axis, 5, depth).Shape()
                part = BRepAlgoAPI_Cut(box, drill).Shape()
                path = Path(directory) / "plate.step"
                writer = STEPControl_Writer()
                writer.Transfer(part, STEPControl_AsIs)
                writer.Write(str(path))
                facts = self.run_worker("step", path.read_bytes())["facts"]
                self.assertEqual(facts["input_length_units"], ["millimetre"])
                self.assertEqual(facts["solid_count"], 1)
                self.assertEqual(facts["face_count"], 7 if through else 8)
                self.assertEqual(len(facts["assembly"]), 1)
                self.assertTrue(facts["assembly"][0]["name"])
                self.assertEqual(facts["transferred_pmi_counts"]["datums"], 0)
                for actual, expected in zip(facts["bbox_mm"], [0, 0, 0, 80, 50, 10]):
                    self.assertAlmostEqual(actual, expected, places=6)
                self.assertAlmostEqual(facts["solid_volume_sum_mm3"], 40000 - 3.141592653589793 * 25 * (10 if through else 3), places=5)
                self.assertEqual(facts["simple_through_bore_segments_mm"], [{"diameter": 10, "count": 1}] if through else [])

    def test_invalid_upload_has_no_substitute_facts(self):
        self.run_worker("step", b"ISO-10303-21; HEADER; ENDSEC; END-ISO-10303-21;", success=False)
        self.run_worker("pdf", b"%PDF-not-a-pdf", success=False)
        self.run_worker("image", b"not an image", success=False)

    def test_ap242_assembly_transfers_instances_and_semantic_pmi(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "assembly.step"
            document = TDocStd_Document(TCollection_ExtendedString("support test"))
            tool = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
            shape = BRepPrimAPI_MakeCylinder(5, 20).Shape()
            part, assembly = tool.AddShape(shape), tool.NewShape()
            TDataStd_Name.Set_s(part, TCollection_ExtendedString("Pin"))
            TDataStd_Name.Set_s(assembly, TCollection_ExtendedString("Pins"))
            tool.AddComponent(assembly, part, TopLoc_Location())
            translation = gp_Trsf()
            translation.SetTranslation(gp_Vec(20, 0, 0))
            tool.AddComponent(assembly, part, TopLoc_Location(translation))
            tool.UpdateAssemblies()
            dimensions = XCAFDoc_DocumentTool.DimTolTool_s(document.Main())
            dimension = dimensions.AddDimension()
            obj = XCAFDimTolObjects_DimensionObject()
            obj.SetType(XCAFDimTolObjects_DimensionType_Size_Diameter)
            obj.SetValue(10)
            XCAFDoc_Dimension.Set_s(dimension).SetObject(obj)
            face = TopExp_Explorer(shape, TopAbs_FACE).Current()
            dimensions.SetDimension(tool.AddSubShape(part, face), dimension)
            writer = STEPCAFControl_Writer()
            self.assertTrue(Interface_Static.SetCVal_s("write.step.schema", "AP242DIS"))
            self.assertTrue(writer.Transfer(document))
            writer.Write(str(path))
            data = path.read_bytes()
            self.assertIn(b"AP242", data)
            facts = self.run_worker("step", data)["facts"]
            self.assertEqual(facts["solid_count"], 2)
            self.assertAlmostEqual(facts["bbox_mm"][3], 25, places=6)
            self.assertEqual(facts["assembly"], [{"name": "Pins", "components": [{"name": "Pin"}, {"name": "Pin"}]}])
            self.assertEqual(facts["simple_through_bore_segments_mm"], [])
            self.assertEqual(facts["transferred_pmi_counts"]["dimensions"], 1)
            self.assertEqual(facts["transferred_pmi_annotations"], [{"category": "dimensions", "kind": "Size_Diameter"}])

    def test_pdf_page_cap_and_label_evidence(self):
        result = self.run_worker("pdf", vector_pdf("MATERIAL: 6061 Aluminum", pages=4))
        self.assertEqual(result["facts"]["pages"], 4)
        self.assertEqual(result["facts"]["pages_attempted"], 3)
        self.assertEqual(result["facts"]["pages_with_readable_text"], [1, 2, 3])
        self.assertEqual([image["page"] for image in result["images"]], [1, 2, 3])
        self.assertEqual(result["facts"]["fields"]["material"]["status"], "observed")
        self.assertEqual(result["facts"]["fields"]["quantity"], {"status": "not_found"})

    def test_scanned_image_ocr_stays_uncertain(self):
        with tempfile.TemporaryDirectory() as directory:
            image = Image.new("L", (1200, 400), 255)
            ImageDraw.Draw(image).text((100, 120), "REVISION: B52", fill=0, font_size=68)
            path = Path(directory) / "drawing.png"
            image.save(path)
            facts = self.run_worker("image", path.read_bytes())["facts"]
            self.assertEqual(facts["fields"]["revision"],
                             {"status": "uncertain", "evidence": [{"text": "B52", "page": 1, "source": "ocr"}]})

    def test_chinese_labels_and_conflict(self):
        fields = drawing_fields([
            (1, "pdf_text", "图号：A-12 材质：SUS304\n未注公差: ±0.05\n数量: 2件\n版次: B"),
            (2, "ocr", "材质: SUS316\n表面处理: 阳极氧化"),
        ])
        self.assertEqual(fields["drawing_number"]["status"], "observed")
        self.assertEqual(fields["tolerance"]["evidence"][0]["text"], "±0.05")
        self.assertEqual(fields["quantity"]["evidence"][0]["text"], "2件")
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")
        self.assertEqual(fields["finish"]["status"], "uncertain")
        self.assertEqual(fields["material"]["status"], "uncertain")
        self.assertEqual([item["page"] for item in fields["material"]["evidence"]], [1, 2])

    def test_layout_headings_are_not_values_and_internal_spaces_do_not_truncate(self):
        fields = drawing_fields([
            (1, "pdf_text", "MATERIAL     REVISION\nFINISH:     DRAWN BY\nMATERIAL: Aluminum  6061-T6  REVISION: B\nTITLE: Brushed surface finish"),
        ])
        self.assertEqual(fields["material"], {"status": "uncertain", "evidence": [
            {"text": "Aluminum 6061-T6", "page": 1, "source": "pdf_text"},
        ]})
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")
        self.assertEqual(fields["finish"]["status"], "uncertain")
        self.assertEqual(fields["title"]["evidence"][0]["text"], "Brushed surface finish")

    def test_adjacent_chinese_labels_with_colons_are_separate(self):
        fields = drawing_fields([(1, "pdf_text", "材料：SUS304数量：2件图号：A-12版次：B")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["quantity"]["evidence"][0]["text"], "2件")
        self.assertEqual(fields["drawing_number"]["evidence"][0]["text"], "A-12")
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")

    def test_qualified_labels_do_not_supply_unqualified_fields(self):
        fields = drawing_fields([
            (1, "pdf_text", "最小数量：100件\n替代材料：SUS316\nMinimum quantity: 101\n"
                            "TITLE: Bracket Minimum quantity: 101"),
        ])
        self.assertEqual(fields["quantity"]["status"], "not_found")
        self.assertEqual(fields["material"]["status"], "not_found")

    def test_pipe_columns_keep_layout_fields_and_titles_keep_label_words(self):
        fields = drawing_fields([
            (1, "pdf_text", "| MATERIAL    SUS304 | QUANTITY    20 |\nTITLE:  Surface Finish"),
        ])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["quantity"]["evidence"][0]["text"], "20")
        self.assertEqual(fields["quantity"]["status"], "uncertain")
        self.assertEqual(fields["title"]["evidence"][0]["text"], "Surface Finish")
        self.assertEqual(fields["finish"]["status"], "not_found")

    def test_adjacent_labels_after_chinese_values_are_uncertain(self):
        fields = drawing_fields([(1, "pdf_text", "材料：不锈钢图号：A-12")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "不锈钢")
        self.assertEqual(fields["drawing_number"]["evidence"][0]["text"], "A-12")
        self.assertEqual(fields["material"]["status"], "uncertain")
        self.assertEqual(fields["drawing_number"]["status"], "uncertain")

    def test_pipe_cells_do_not_capture_unsupported_columns(self):
        fields = drawing_fields([(1, "pdf_text", "| MATERIAL: | HARDNESS: 52 HRC | REVISION: B |")])
        self.assertEqual(fields["material"]["status"], "not_found")
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")

    def test_tolerance_in_numbered_note(self):
        fields = drawing_fields([(1, "pdf_text", "1. General tolerances: ±0.1 mm")])
        self.assertEqual(fields["tolerance"], {"status": "observed", "evidence": [
            {"text": "±0.1 mm", "page": 1, "source": "pdf_text"},
        ]})

    def test_trailing_empty_heading_ends_previous_value(self):
        fields = drawing_fields([(1, "pdf_text", "MATERIAL: SUS304    REVISION")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["material"]["status"], "uncertain")
        self.assertEqual(fields["revision"]["status"], "not_found")

    def test_unsupported_heading_does_not_hide_later_columns(self):
        fields = drawing_fields([(1, "pdf_text", "DRAWN BY: Wu    MATERIAL: SUS304    REV: B")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["material"]["status"], "uncertain")
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")

    def test_semicolon_delimits_explicit_labels(self):
        fields = drawing_fields([(1, "pdf_text", "MATERIAL: SUS304; REVISION: B")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["revision"]["evidence"][0]["text"], "B")

    def test_qualified_attached_label_ends_value_without_adding_a_field(self):
        fields = drawing_fields([(1, "pdf_text", "材料：SUS304最小数量：100件")])
        self.assertEqual(fields["material"]["evidence"][0]["text"], "SUS304")
        self.assertEqual(fields["material"]["status"], "uncertain")
        self.assertEqual(fields["quantity"]["status"], "not_found")


if __name__ == "__main__":
    unittest.main()
