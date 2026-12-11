"""Current catalog-export evidence and streaming parser; no platform writes here."""
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from pathlib import PurePosixPath
import re
import hashlib
import stat
import zlib
from typing import Literal
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

from .domain import GenerationError
from .planning import file_hash
from .prices import BackendPrice
from .readers import retail


@dataclass(frozen=True)
class CatalogExportIntent:
    run_id: str
    brand_code: str
    store_name: str
    store_id: str
    operator_id: str
    submitted_after: str
    expected_products: int
    expected_skus: int
    expected_parts: int
    baseline_ids: tuple[str, ...]
    contract_version: str
    container_format: Literal['XLSX','ZIP'] = 'XLSX'
    exclusive_operator: bool = False


@dataclass(frozen=True)
class CatalogExportSubmission:
    acknowledged: bool
    platform_ids: tuple[str, ...] = ()
    business_code: str | None = None
    request_id: str | None = None

    def __post_init__(self):
        # Platform rid is a support trace, never an export task or group ID.
        if self.request_id is not None and (not isinstance(self.request_id,str)
                or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,200}',self.request_id)):
            raise GenerationError('CATALOG_EXPORT_RECEIPT_INVALID')


@dataclass(frozen=True)
class CatalogExportPart:
    task_id: str
    file_name: str
    created_at: str
    status: Literal['PENDING','COMPLETE','FAILED']


@dataclass(frozen=True)
class CatalogExportPoll:
    state: Literal['PENDING','COMPLETE','FAILED','AMBIGUOUS','WAITING_FOR_OPERATOR']
    parts: tuple[CatalogExportPart, ...] = ()
    reason: str | None = None


@dataclass(frozen=True)
class CatalogExportFile:
    task_id: str
    file_name: str
    path: Path
    sha256: str
    size: int
    created_at: str
    downloaded_at: str
    workbook_count: int = 1
    archive_file_name: str | None = None
    archive_member: str | None = None
    archive_sha256: str | None = None
    archive_path: Path | None = None


@dataclass(frozen=True)
class CatalogSkuLineage:
    task_id: str
    file_name: str
    spu_row: int
    sku_row: int
    spu_task_id: str = ''
    spu_file_name: str = ''
    archive_file_name: str | None = None
    archive_member: str | None = None
    archive_sha256: str | None = None
    spu_archive_file_name: str | None = None
    spu_archive_member: str | None = None
    spu_archive_sha256: str | None = None


@dataclass(frozen=True)
class CatalogExportSnapshot:
    prices: list[BackendPrice]
    products: int
    skus: int
    diagnostics: list[dict]
    lineage: dict[str, CatalogSkuLineage]


def catalog_export_task_count(intent: CatalogExportIntent) -> int:
    """A ZIP task contains expected_parts workbooks; legacy XLSX has one per task."""
    if intent.container_format not in ('XLSX','ZIP'):
        raise GenerationError('CATALOG_CONTAINER_FORMAT_INVALID')
    return 1 if intent.container_format=='ZIP' else intent.expected_parts


# Explicit finite limits reject oversized exports; they never truncate a snapshot.
CATALOG_MAX_PRODUCTS = 200_000
CATALOG_MAX_SKUS = 2_000_000
CATALOG_MAX_PARTS = 64
CATALOG_MAX_FILE_BYTES = 128 * 1024 * 1024
CATALOG_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024
CATALOG_MAX_SHARED_STRINGS = 2_000_000
CATALOG_MAX_STRING_CHARS = 64 * 1024 * 1024
_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
_SPU_HEADERS = {'A': '商品编码', 'B': '商品ID', 'N': '价格类型', 'X': '状态'}
_SKU_HEADERS = {'A': '商品编码', 'B': 'SKU编码', 'C': 'SKU ID',
                'E': '销售价', 'F': '吊牌价', 'G': '是否禁用'}


class _CatalogXmlReader:
    """Scan streaming XML for DTD/entity declarations before ElementTree sees it."""
    def __init__(self, stream):
        self.stream = stream
        self.tail = b''

    def read(self, size=-1):
        chunk = self.stream.read(size)
        # The platform contract is UTF-8 XML. Reject UTF-16/32 rather than let
        # an alternate byte encoding bypass declaration scanning.
        if b'\x00' in chunk:
            raise GenerationError('CATALOG_XML_ENCODING_UNSUPPORTED')
        scanned = (self.tail + chunk).upper()
        if b'<!DOCTYPE' in scanned or b'<!ENTITY' in scanned:
            raise GenerationError('CATALOG_XML_DTD_FORBIDDEN')
        self.tail = scanned[-16:]
        return chunk


def _catalog_xml(archive: ZipFile, member: str):
    if archive.getinfo(member).file_size > 2 * 1024 * 1024:
        raise GenerationError('CATALOG_XML_METADATA_LIMIT')
    with archive.open(member) as stream:
        return ET.parse(_CatalogXmlReader(stream)).getroot()


def _catalog_member_name(value: str) -> str:
    if not value or '\\' in value or ':' in value or '\x00' in value:
        raise GenerationError('CATALOG_UNSAFE_ZIP_MEMBER')
    if value.startswith('/'):
        raise GenerationError('CATALOG_UNSAFE_ZIP_MEMBER')
    parts = PurePosixPath(value).parts
    if any(part in ('.', '..') for part in value.split('/')) or not parts:
        raise GenerationError('CATALOG_UNSAFE_ZIP_MEMBER')
    return value


def _catalog_relationship_target(member: str, target: str) -> str:
    if not target or '\\' in target or ':' in target or '\x00' in target:
        raise GenerationError('CATALOG_UNSAFE_RELATIONSHIP')
    # Nested printer settings use ../ legitimately. Resolve inside the package,
    # never extract files or allow a relationship to escape its ZIP root.
    parts = [] if target.startswith('/') else list(PurePosixPath(member).parent.parent.parts)
    for part in target.lstrip('/').split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            if not parts:
                raise GenerationError('CATALOG_UNSAFE_RELATIONSHIP')
            parts.pop()
        else:
            parts.append(part)
    return _catalog_member_name('/'.join(parts))


def _catalog_members(archive: ZipFile) -> dict[str, str]:
    members = archive.infolist()
    names = [item.filename for item in members]
    if len(members) > 4096 or len(set(names)) != len(names):
        raise GenerationError('CATALOG_ZIP_MEMBERS_INVALID')
    if sum(item.file_size for item in members) > CATALOG_MAX_EXPANDED_BYTES:
        raise GenerationError('CATALOG_EXPANDED_SIZE_LIMIT')
    for item in members:
        _catalog_member_name(item.filename)
        if item.flag_bits & 1 or stat.S_ISLNK(item.external_attr >> 16):
            raise GenerationError('CATALOG_UNSAFE_ZIP_MEMBER')
        if item.filename.endswith('.rels'):
            for relation in _catalog_xml(archive, item.filename):
                if relation.attrib.get('TargetMode', '').lower() == 'external':
                    raise GenerationError('CATALOG_EXTERNAL_RELATIONSHIP_FORBIDDEN')
                target = _catalog_relationship_target(item.filename, relation.attrib.get('Target', ''))
                if target not in names:
                    raise GenerationError('CATALOG_RELATIONSHIP_TARGET_MISSING')
    relationships = {}
    for relation in _catalog_xml(archive, 'xl/_rels/workbook.xml.rels'):
        ident = relation.attrib.get('Id')
        if not ident or ident in relationships:
            raise GenerationError('CATALOG_WORKBOOK_RELATIONSHIP_INVALID')
        target = _catalog_relationship_target('xl/_rels/workbook.xml.rels', relation.attrib['Target'])
        relationships[ident] = target
    sheets = {}
    workbook = _catalog_xml(archive, 'xl/workbook.xml')
    for sheet in workbook.findall(f'{{{_MAIN}}}sheets/{{{_MAIN}}}sheet'):
        name = sheet.attrib.get('name')
        if name in sheets:
            raise GenerationError('CATALOG_DUPLICATE_SHEET')
        sheets[name] = relationships[sheet.attrib[f'{{{_REL}}}id']]
    if not {'SPU信息', 'SKU信息'} <= sheets.keys():
        raise GenerationError('CATALOG_REQUIRED_SHEET_MISSING')
    return sheets


def _catalog_shared_strings(archive: ZipFile) -> list[str]:
    values = []
    characters = 0
    if 'xl/sharedStrings.xml' in archive.namelist():
        with archive.open('xl/sharedStrings.xml') as stream:
            for _, node in ET.iterparse(_CatalogXmlReader(stream), events=('end',)):
                if node.tag != f'{{{_MAIN}}}si':
                    continue
                value = ''.join(text.text or '' for text in node.iter(f'{{{_MAIN}}}t'))
                characters += len(value)
                if len(values) >= CATALOG_MAX_SHARED_STRINGS or characters > CATALOG_MAX_STRING_CHARS:
                    raise GenerationError('CATALOG_SHARED_STRING_LIMIT')
                values.append(value)
                node.clear()
    return values


def _catalog_rows(archive, member, shared, headers):
    """Read real row elements, deliberately ignoring worksheet dimensions."""
    last_row = 0
    header_seen = False
    row_tag = f'{{{_MAIN}}}row'
    formula_tag, value_tag, text_tag = (f'{{{_MAIN}}}{name}' for name in ('f', 'v', 't'))
    row_match = re.compile(r'[1-9][0-9]{0,6}').fullmatch
    index_match = re.compile(r'[0-9]{1,9}').fullmatch
    with archive.open(member) as stream:
        for _, node in ET.iterparse(_CatalogXmlReader(stream), events=('end',)):
            if node.tag != row_tag:
                continue
            raw_number = node.attrib.get('r', '')
            if not row_match(raw_number):
                raise GenerationError('CATALOG_ROW_NUMBER_INVALID')
            number = int(raw_number)
            if number <= last_row or number > 1_048_576:
                raise GenerationError('CATALOG_ROW_NUMBER_INVALID')
            last_row = number
            values = {}
            digits = len(raw_number)
            for cell in node:
                reference = cell.attrib.get('r', '')
                # Equivalent to [A-Z]{1,3} followed by this canonical row number.
                # Validate even ignored columns without millions of regex compilations.
                column = reference[:-digits]
                if (not reference.endswith(raw_number) or not 1 <= len(column) <= 3
                        or not column.isascii() or not column.isalpha() or not column.isupper()):
                    raise GenerationError('CATALOG_CELL_REFERENCE_INVALID')
                if column not in headers:
                    continue
                if column in values:
                    raise GenerationError('CATALOG_DUPLICATE_CELL')
                if cell.find(formula_tag) is not None:
                    raise GenerationError('CATALOG_FORMULA_FORBIDDEN')
                raw = cell.find(value_tag)
                value = raw.text if raw is not None else None
                kind = cell.attrib.get('t')
                if kind == 's':
                    if not value or not index_match(value) or int(value) >= len(shared):
                        raise GenerationError('CATALOG_SHARED_STRING_INDEX_INVALID')
                    value = shared[int(value)]
                elif kind == 'inlineStr':
                    value = ''.join(text.text or '' for text in cell.iter(text_tag))
                elif kind in ('e', 'b'):
                    raise GenerationError('CATALOG_CELL_TYPE_INVALID')
                values[column] = value
            if number == 2:
                if values != headers:
                    raise GenerationError('CATALOG_SCHEMA_CHANGED')
                header_seen = True
            elif number > 2:
                if not header_seen:
                    raise GenerationError('CATALOG_HEADER_MISSING')
                if any(value not in (None, '') for value in values.values()):
                    yield number, values
            node.clear()
    if not header_seen:
        raise GenerationError('CATALOG_HEADER_MISSING')


def _catalog_entity_id(raw: str | None) -> str:
    if not isinstance(raw, str) or not raw or len(raw) > 64:
        raise GenerationError('CATALOG_ID_INVALID')
    try:
        value = Decimal(raw)
    except InvalidOperation as exc:
        raise GenerationError('CATALOG_ID_INVALID') from exc
    # A finite integral Decimal is exact; bound before int to avoid huge exponents.
    if not value.is_finite() or value <= 0 or value.adjusted() >= 64 \
            or value != value.to_integral_value():
        raise GenerationError('CATALOG_ID_INVALID')
    return str(int(value))


def _catalog_amount(raw):
    try:
        return retail(raw)
    except GenerationError:
        return None


def _catalog_validate_file(source: CatalogExportFile, suffix: str = '.xlsx'):
    if not isinstance(source, CatalogExportFile) or not isinstance(source.path, Path):
        raise GenerationError('CATALOG_FILE_INVALID')
    if not source.path.is_absolute() or source.path.suffix.lower() != suffix:
        raise GenerationError('CATALOG_FILE_PATH_INVALID')
    for path in (source.path, *source.path.parents):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
            raise GenerationError('CATALOG_FILE_LINK_FORBIDDEN')
    info = source.path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise GenerationError('CATALOG_FILE_LINK_FORBIDDEN')
    if type(source.size) is not int or source.size <= 0 or source.size > CATALOG_MAX_FILE_BYTES \
            or source.size != info.st_size:
        raise GenerationError('CATALOG_FILE_SIZE_INVALID')
    if not isinstance(source.sha256, str) or not re.fullmatch(r'[0-9a-f]{64}', source.sha256) \
            or file_hash(source.path) != source.sha256:
        raise GenerationError('CATALOG_FILE_HASH_MISMATCH')
    if not isinstance(source.task_id, str) or not source.task_id.strip() \
            or not isinstance(source.file_name, str) \
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', source.file_name) \
            or not source.file_name or source.file_name in ('.', '..'):
        raise GenerationError('CATALOG_FILE_IDENTITY_INVALID')


def _catalog_safe_expansion_path(path: Path):
    if not isinstance(path,Path) or not path.is_absolute() or path.resolve()!=path:
        raise GenerationError('CATALOG_ARCHIVE_PATH_INVALID')
    for item in (path,*path.parents):
        if item.exists() or item.is_symlink():
            info=item.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info,'st_file_attributes',0)&0x400:
                raise GenerationError('CATALOG_FILE_LINK_FORBIDDEN')
            if item==path and stat.S_ISREG(info.st_mode) and info.st_nlink!=1:
                raise GenerationError('CATALOG_FILE_LINK_FORBIDDEN')


def _catalog_archive_members(archive: ZipFile, expected: int):
    members=archive.infolist()
    if len(members)!=expected or len({m.filename.casefold() for m in members})!=len(members):
        raise GenerationError('CATALOG_ARCHIVE_MEMBERS_INVALID')
    if sum(m.file_size for m in members)>CATALOG_MAX_EXPANDED_BYTES:
        raise GenerationError('CATALOG_EXPANDED_SIZE_LIMIT')
    for member in members:
        _catalog_member_name(member.filename)
        if ('/' in member.filename or member.is_dir() or not member.filename.lower().endswith('.xlsx')
                or member.flag_bits&1 or stat.S_ISLNK(member.external_attr>>16)
                or (stat.S_IFMT(member.external_attr>>16) not in (0,stat.S_IFREG))
                or not 0<member.file_size<=CATALOG_MAX_FILE_BYTES):
            raise GenerationError('CATALOG_ARCHIVE_MEMBER_INVALID')
    return members


def expand_catalog_export_archives(files: list[CatalogExportFile], intent: CatalogExportIntent,
                                   directory: Path) -> list[CatalogExportFile]:
    """Expand a confirmed ZIP, retaining its one real task ID on every workbook.

    Explicit archive_path and child hashes bind reuse to the original archive.
    No member paths are extracted directly and mismatching files are never replaced.
    """
    if not isinstance(intent,CatalogExportIntent) or not isinstance(files,list):
        raise GenerationError('CATALOG_INTENT_INVALID')
    if intent.container_format=='XLSX':
        return files
    if intent.container_format!='ZIP' or len(files)!=1 or type(intent.expected_parts) is not int \
            or not 1<=intent.expected_parts<=CATALOG_MAX_PARTS:
        raise GenerationError('CATALOG_PARTS_INCOMPLETE')
    source=files[0]
    _catalog_validate_file(source,'.zip')
    if source.task_id in intent.baseline_ids or any((source.archive_member,source.archive_file_name,source.archive_sha256,source.archive_path)):
        raise GenerationError('CATALOG_ARCHIVE_IDENTITY_INVALID')
    _catalog_safe_expansion_path(directory)
    directory.mkdir(parents=True,exist_ok=True)
    result=[]
    try:
        with ZipFile(source.path) as archive:
            for index,member in enumerate(_catalog_archive_members(archive,intent.expected_parts),1):
                target=directory/f'workbook-{index:04d}.xlsx'
                partial=directory/f'workbook-{index:04d}.partial'
                _catalog_safe_expansion_path(target);_catalog_safe_expansion_path(partial)
                digest=hashlib.sha256()
                size=0
                # Reading every byte verifies the ZIP member CRC, even on reuse.
                with archive.open(member) as stream:
                    output=partial.open('xb') if not target.exists() and not partial.exists() else None
                    try:
                        for chunk in iter(lambda:stream.read(1024*1024),b''):
                            size+=len(chunk)
                            if size>member.file_size or size>CATALOG_MAX_FILE_BYTES:
                                raise GenerationError('CATALOG_FILE_SIZE_INVALID')
                            digest.update(chunk)
                            if output is not None:output.write(chunk)
                    finally:
                        if output is not None:output.close()
                value=digest.hexdigest()
                existing=target if target.exists() else partial
                if size!=member.file_size or existing.stat().st_size!=size or file_hash(existing)!=value:
                    raise GenerationError('CATALOG_ARCHIVE_MEMBER_CHANGED')
                if target.exists() and partial.exists():
                    raise GenerationError('CATALOG_ARCHIVE_MEMBER_CHANGED')
                if existing==partial:partial.rename(target)
                result.append(CatalogExportFile(source.task_id,member.filename,target,value,size,
                    source.created_at,source.downloaded_at,archive_file_name=source.file_name,
                    archive_member=member.filename,archive_sha256=source.sha256,archive_path=source.path))
        _catalog_validate_file(source,'.zip')
    except (BadZipFile,OSError,RuntimeError,ValueError,EOFError,zlib.error) as exc:
        raise GenerationError('CATALOG_ARCHIVE_UNREADABLE') from exc
    return result


def _catalog_validate_archive_lineage(files: list[CatalogExportFile], intent: CatalogExportIntent):
    if any(not isinstance(f,CatalogExportFile) or not isinstance(f.path,Path) for f in files):
        raise GenerationError('CATALOG_FILE_INVALID')
    if intent.container_format=='XLSX':
        if any(any((f.archive_member,f.archive_file_name,f.archive_sha256,f.archive_path)) for f in files):
            raise GenerationError('CATALOG_ARCHIVE_IDENTITY_INVALID')
        return
    if intent.container_format!='ZIP' or not files or len({f.path.parent for f in files})!=1:
        raise GenerationError('CATALOG_ARCHIVE_IDENTITY_INVALID')
    try:
        first=files[0]
        if not isinstance(first.archive_path,Path):raise ValueError('archive path')
        source=CatalogExportFile(first.task_id,first.archive_file_name,first.archive_path,
            first.archive_sha256,first.archive_path.stat().st_size,first.created_at,first.downloaded_at)
        _catalog_validate_file(source,'.zip')
        if any(f.task_id!=source.task_id or f.archive_file_name!=source.file_name or
               f.archive_sha256!=source.sha256 or f.archive_member!=f.file_name or
               f.archive_path!=source.path for f in files):
            raise ValueError('archive member identity')
        with ZipFile(source.path) as archive:
            members=_catalog_archive_members(archive,intent.expected_parts)
            if [(m.filename,m.file_size) for m in members]!=[(f.archive_member,f.size) for f in files]:
                raise ValueError('archive membership')
            for member,child in zip(members,files):
                with archive.open(member) as stream:
                    if hashlib.file_digest(stream,'sha256').hexdigest()!=child.sha256:
                        raise ValueError('archive member hash')
    except (OSError,ValueError,TypeError,KeyError,BadZipFile,RuntimeError,EOFError,zlib.error) as exc:
        raise GenerationError('CATALOG_ARCHIVE_IDENTITY_INVALID') from exc


def parse_catalog_exports(files: list[CatalogExportFile], intent: CatalogExportIntent,
                          codes: set[str], grain: str = 'PLU') -> CatalogExportSnapshot:
    """Build a complete export-time snapshot; any incomplete partition blocks it.

    Whole-catalog identities/counts are validated before selecting target prices.
    Numeric amounts retain their exact Decimal, including invalid amounts. The
    existing comparer validates them; only missing/unparseable prices are None.
    """
    if grain not in ('PLU', 'SKU') or not isinstance(codes, set) \
            or any(not isinstance(code, str) or not code for code in codes):
        raise GenerationError('CATALOG_TARGETS_INVALID')
    if not isinstance(intent, CatalogExportIntent) or not isinstance(files, list):
        raise GenerationError('CATALOG_INTENT_INVALID')
    for value, maximum in ((intent.expected_products, CATALOG_MAX_PRODUCTS),
                           (intent.expected_skus, CATALOG_MAX_SKUS),
                           (intent.expected_parts, CATALOG_MAX_PARTS)):
        if type(value) is not int or not 0 <= value <= maximum:
            raise GenerationError('CATALOG_EXPECTED_COUNT_INVALID')
    if intent.expected_parts < 1 or len(files) != intent.expected_parts:
        raise GenerationError('CATALOG_PARTS_INCOMPLETE')
    _catalog_validate_archive_lineage(files,intent)
    products = {}
    product_ids = set()
    sku_owners = {}
    sku_ids = set()
    selected = []
    tasks, paths, hashes = set(), set(), set()
    diagnostics = []
    try:
        for source in files:
            _catalog_validate_file(source)
            resolved = source.path.resolve()
            task_key=(source.task_id,source.archive_member) if intent.container_format=='ZIP' else source.task_id
            if task_key in tasks or resolved in paths or source.sha256 in hashes \
                    or source.task_id in intent.baseline_ids:
                raise GenerationError('CATALOG_DUPLICATE_PART')
            tasks.add(task_key)
            paths.add(resolved)
            hashes.add(source.sha256)
            with ZipFile(source.path) as archive:
                sheets = _catalog_members(archive)
                shared = _catalog_shared_strings(archive)
                for row, cells in _catalog_rows(archive, sheets['SPU信息'], shared, _SPU_HEADERS):
                    code, ident = cells.get('A'), _catalog_entity_id(cells.get('B'))
                    if not code or code in products or ident in product_ids:
                        raise GenerationError('CATALOG_DUPLICATE_OR_MISSING_PRODUCT')
                    products[code] = (ident, cells.get('N') or '', row, source)
                    product_ids.add(ident)
                    if len(products) > intent.expected_products:
                        raise GenerationError('CATALOG_PRODUCT_COUNT_MISMATCH')
                for row, cells in _catalog_rows(archive, sheets['SKU信息'], shared, _SKU_HEADERS):
                    code, sku, ident = cells.get('A'), cells.get('B'), _catalog_entity_id(cells.get('C'))
                    if not code or not sku or sku in sku_owners or ident in sku_ids:
                        raise GenerationError('CATALOG_DUPLICATE_OR_MISSING_SKU')
                    sku_owners[sku] = code
                    sku_ids.add(ident)
                    if len(sku_owners) > intent.expected_skus:
                        raise GenerationError('CATALOG_SKU_COUNT_MISMATCH')
                    if not sku.startswith(code):
                        diagnostics.append({'kind': 'SKU_PRODUCT_IDENTITY_INVALID', 'sku_code': sku,
                                            'target': (code if grain == 'PLU' else sku) in codes})
                    if (code if grain == 'PLU' else sku) in codes:
                        selected.append((code, sku, ident, _catalog_amount(cells.get('E')),
                                         _catalog_amount(cells.get('F')), cells.get('G'), row, source))
            if source.path.stat().st_size != source.size or file_hash(source.path) != source.sha256:
                raise GenerationError('CATALOG_FILE_CHANGED_DURING_PARSE')
        if len(products) != intent.expected_products or len(sku_owners) != intent.expected_skus:
            raise GenerationError('CATALOG_GLOBAL_COUNTS_MISMATCH')
        if any(code not in products for code in sku_owners.values()):
            raise GenerationError('CATALOG_SKU_PRODUCT_MISSING')
        if intent.container_format=='ZIP':
            # Reject original-container replacement while workbook parsing ran.
            first=files[0]
            if file_hash(first.archive_path)!=first.archive_sha256:
                raise GenerationError('CATALOG_FILE_CHANGED_DURING_PARSE')
    except (BadZipFile, ET.ParseError, KeyError, OSError, RuntimeError) as exc:
        raise GenerationError('CATALOG_EXPORT_UNREADABLE') from exc
    prices, lineage = [], {}
    for code, sku, ident, sale, tag, disabled, row, source in selected:
        product_id, price_type, spu_row, spu_source = products[code]
        status = '启用中' if disabled == '否' else '禁用中' if disabled == '是' else 'UNKNOWN'
        prices.append(BackendPrice(code, sku, product_id, ident, sale, tag, status, price_type))
        lineage[sku] = CatalogSkuLineage(source.task_id, source.file_name, spu_row, row,
            spu_source.task_id, spu_source.file_name,source.archive_file_name,source.archive_member,
            source.archive_sha256,spu_source.archive_file_name,spu_source.archive_member,spu_source.archive_sha256)
    return CatalogExportSnapshot(prices, len(products), len(sku_owners), diagnostics, lineage)
