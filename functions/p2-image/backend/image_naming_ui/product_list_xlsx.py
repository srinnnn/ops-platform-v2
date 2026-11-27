"""Portable Excel writer; identifiers and URL cells are literal text."""
from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

def make_xlsx(headers, rows):
    wb=Workbook(); ws=wb.active; ws.title='商品清单'
    ws.append(headers)
    for row in rows: ws.append(row)
    widths=[18,20,36,48,12,12,12,14,20,20,20,36]
    for i in range(1,len(headers)+1): ws.column_dimensions[get_column_letter(i)].width=widths[i-1] if i<=len(widths) else 20
    for row in ws:
        for cell in row:
            cell.font=Font(name='Microsoft YaHei',size=11,bold=cell.row==1)
            cell.alignment=Alignment(vertical='center',wrap_text=cell.column==3)
            if isinstance(cell.value,str): cell.data_type='s'; cell.number_format='@'
            elif cell.row>1 and cell.value is not None: cell.number_format='0.00'
            if cell.row==1: cell.fill=PatternFill('solid',fgColor='D9D9D9')
        ws.row_dimensions[row[0].row].height=36
    ws.freeze_panes='A2'; ws.sheet_view.showGridLines=False
    output=BytesIO(); wb.save(output); return output.getvalue()
