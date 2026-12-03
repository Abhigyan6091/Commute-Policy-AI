"""Prompt-driven policy drafting and targeted section patching for administrators."""
import json
import re
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from starlette.concurrency import run_in_threadpool

from app.ingestion import HEADING, make_chunks, parse_document
from app.security import suspicious

COMPANY_NAMES = {
    'COMPANY_A': 'Apex Technologies',
    'COMPANY_B': 'Nova Digital',
    'COMPANY_C': 'Vertex Systems',
}


def _section_sort_key(section_number: str) -> tuple:
    """Sort dotted numeric section numbers naturally (e.g. '4.2' before '10')."""
    if not section_number:
        return ((0, 0),)
    parts = []
    for part in section_number.split('.'):
        parts.append((0, int(part)) if part.isdigit() else (1, part))
    return tuple(parts)


def _strip_heading_line(text: str, section_number: str, section_title: str) -> str:
    """Remove a leading section heading line if present to prevent duplicate headers."""
    lines = text.strip().splitlines()
    if not lines:
        return ''
    first = lines[0].strip()
    match = HEADING.match(first)
    if match and match.group(1) == section_number:
        return '\n'.join(lines[1:]).strip()
    if section_title and first.lower() == f'{section_number}. {section_title}'.lower():
        return '\n'.join(lines[1:]).strip()
    return text.strip()


def _merge_chunk_texts(texts: list[str]) -> str:
    """Merge chunks from the same section while deduplicating overlapping suffix/prefix words."""
    if not texts:
        return ''
    merged = texts[0].strip()
    for nxt in texts[1:]:
        nxt_clean = nxt.strip()
        if not nxt_clean or nxt_clean in merged:
            continue
        merged_words = merged.split()
        next_words = nxt_clean.split()
        max_overlap = min(len(merged_words), len(next_words), 100)
        overlap = 0
        for size in range(max_overlap, 0, -1):
            if merged_words[-size:] == next_words[:size]:
                overlap = size
                break
        tail = ' '.join(next_words[overlap:]).strip()
        if tail:
            merged = f'{merged}\n{tail}'
    return merged


def reconstruct_sections(chunks) -> list[dict]:
    """Reconstruct ordered unique policy sections from stored active chunks."""
    grouped: dict[tuple[str, str], list[str]] = OrderedDict()
    ordered_chunks = sorted(
        chunks,
        key=lambda c: (_section_sort_key(c.section_number), c.page_number or 0, c.chunk_id),
    )
    for chunk in ordered_chunks:
        if not chunk.section_number and chunk.section_title == 'Unnumbered section':
            continue
        key = (chunk.section_number, chunk.section_title)
        body = _strip_heading_line(chunk.text, chunk.section_number, chunk.section_title)
        if body:
            grouped.setdefault(key, []).append(body)

    sections = []
    for (sec_num, sec_title), parts in grouped.items():
        sections.append({
            'section_number': sec_num,
            'section_title': sec_title,
            'body': _merge_chunk_texts(parts),
        })
    return sections


def _next_section_number(sections: list[dict]) -> int:
    """Return next top-level integer section number."""
    nums = [int(s['section_number'].split('.')[0]) for s in sections if s['section_number'].split('.')[0].isdigit()]
    return (max(nums) + 1) if nums else 1


def _render_policy_document(company_id: str, next_version: int, sections: list[dict]) -> str:
    """Render full structured policy document with form-feed pagination (4 sections/page)."""
    company_label = COMPANY_NAMES.get(company_id, company_id)
    rendered_sections = [
        f"{s['section_number']}. {s['section_title']}\n{s['body'].strip()}"
        for s in sorted(sections, key=lambda item: _section_sort_key(item['section_number']))
    ]
    pages = ['\n\n'.join(rendered_sections[i:i + 4]) for i in range(0, len(rendered_sections), 4)]
    header = f"CORPORATE TRANSPORT POLICY — {company_label} ({company_id})\nVersion {next_version}\n\n"
    return header + '\f'.join(pages)


async def create_policy_draft(db, retriever, llm, settings, principal, prompt: str, request_id: str) -> dict:
    """Generate a targeted policy update draft using the LLM, save a new .txt file, and record metadata."""
    active_version = await run_in_threadpool(db.active, principal.company_id)
    next_version = await run_in_threadpool(db.next_version_number, principal.company_id)
    company_name = COMPANY_NAMES.get(principal.company_id, principal.company_id)

    sections: list[dict] = []
    candidate_sections: list[dict] = []
    if active_version:
        all_chunks = await run_in_threadpool(db.chunks, principal.company_id, active_version)
        sections = reconstruct_sections(all_chunks)
        retrieved, _ = await run_in_threadpool(retriever.retrieve, principal.company_id, active_version, prompt)
        sec_map = {(s['section_number'], s['section_title']): s for s in sections}
        seen_keys = set()
        for chunk in retrieved:
            key = (chunk.section_number, chunk.section_title)
            if key in sec_map and key not in seen_keys:
                seen_keys.add(key)
                candidate_sections.append(sec_map[key])

    section_catalog = [
        {'section_number': s['section_number'], 'section_title': s['section_title']}
        for s in sections
    ]
    next_sec = _next_section_number(sections)

    raw = await llm.generate_policy_patch(
        company_name=company_name,
        prompt=prompt,
        section_catalog=section_catalog,
        candidate_sections=candidate_sections or sections[:3],
        next_section_number=next_sec,
    )
    patch = json.loads(raw)

    action = str(patch.get('action') or ('create' if not sections else 'update')).strip().lower()
    if action not in ('update', 'add', 'create'):
        raise ValueError('Invalid policy patch action from LLM')

    sec_num = str(patch.get('section_number') or next_sec).strip().rstrip('.')
    if not re.match(r'^\d+(?:\.\d+)*$', sec_num):
        sec_num = str(next_sec)
    sec_title = ' '.join(str(patch.get('section_title') or 'Policy Amendment').split())[:100]
    updated_body = _strip_heading_line(str(patch.get('updated_section_body') or ''), sec_num, sec_title)
    summary = str(patch.get('summary') or f'Updated Section {sec_num} — {sec_title}.').strip()

    if not updated_body:
        raise ValueError('Generated section body is empty')
    if suspicious(updated_body) or suspicious(sec_title):
        raise ValueError('Generated policy text failed safety validation')

    previous_text = ''
    new_sections = [dict(s) for s in sections]
    matched_idx = next((i for i, s in enumerate(new_sections) if s['section_number'] == sec_num), None)
    if matched_idx is not None:
        previous_text = new_sections[matched_idx]['body']
        new_sections[matched_idx] = {
            'section_number': sec_num,
            'section_title': sec_title,
            'body': updated_body,
        }
        if action == 'add':
            action = 'update'
    else:
        action = 'create' if not sections else 'add'
        new_sections.append({
            'section_number': sec_num,
            'section_title': sec_title,
            'body': updated_body,
        })

    document_text = _render_policy_document(principal.company_id, next_version, new_sections)
    document_bytes = document_text.encode('utf-8')

    draft_id = uuid4().hex
    stamp = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')
    filename = f"{principal.company_id}_v{next_version}_prompt_{stamp}.txt"

    # Validate before persisting so activation cannot fail on parse/chunk bounds.
    pages = parse_document(filename, document_bytes, settings)
    make_chunks(pages, principal.company_id, draft_id, filename, settings)

    out_dir = (settings.data_dir / 'generated_policies' / principal.company_id).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = (out_dir / filename).resolve()
    if not out_path.is_relative_to(out_dir):
        raise ValueError('Invalid generated policy file path')
    out_path.write_bytes(document_bytes)

    rel_display = f"generated_policies/{principal.company_id}/{filename}"
    record = await run_in_threadpool(
        db.save_draft,
        draft_id,
        principal.company_id,
        principal.user_id,
        prompt,
        filename,
        str(out_path),
        active_version,
        next_version,
        action,
        sec_num,
        sec_title,
        summary,
        previous_text,
        updated_body,
        request_id,
    )

    return {
        'draft_id': record['id'],
        'company_id': record['company_id'],
        'filename': record['filename'],
        'file_path': rel_display,
        'base_version_id': record['base_version_id'],
        'next_version_number': record['next_version_number'],
        'action': record['action'],
        'section_number': record['section_number'],
        'section_title': record['section_title'],
        'summary': record['summary'],
        'previous_section_text': record['previous_section_text'],
        'updated_section_text': record['updated_section_text'],
        'download_url': f"/api/v1/admin/policies/prompt-draft/{record['id']}/download",
        'status': record['status'],
        'created': record['created'],
    }
