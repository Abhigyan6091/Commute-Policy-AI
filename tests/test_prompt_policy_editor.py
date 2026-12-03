import asyncio
import json
from pathlib import Path
import httpx
from app.llm import HostedLLM
from tests.conftest import headers


def test_employee_and_unauth_cannot_use_prompt_policy_editor(system, cfg):
    _, client = system

    # Unauthenticated -> 401
    assert client.post('/api/v1/admin/policies/prompt-draft', json={'prompt': 'Change escort cutoff to 9:30 PM'}).status_code == 401

    # Regular employee -> 403
    emp_headers = headers(cfg, company='COMPANY_A', role='employee')
    r = client.post('/api/v1/admin/policies/prompt-draft', headers=emp_headers, json={'prompt': 'Change escort cutoff to 9:30 PM'})
    assert r.status_code == 403

    # Admin generates a draft, employee still cannot download or activate it -> 403
    admin_headers = headers(cfg, company='COMPANY_A', role='policy_admin')
    draft = client.post('/api/v1/admin/policies/prompt-draft', headers=admin_headers, json={'prompt': 'Change escort cutoff to 9:30 PM'})
    assert draft.status_code == 201
    draft_id = draft.json()['draft_id']

    assert client.get(f'/api/v1/admin/policies/prompt-draft/{draft_id}/download', headers=emp_headers).status_code == 403
    assert client.post(f'/api/v1/admin/policies/prompt-draft/{draft_id}/activate', headers=emp_headers).status_code == 403


def test_admin_prompt_draft_preview_download_and_activate(system, cfg):
    app, client = system
    admin_headers = headers(cfg, company='COMPANY_A', role='policy_admin')
    emp_headers = headers(cfg, company='COMPANY_A', role='employee')

    old_version = app.state.db.active('COMPANY_A')

    # 1. Generate draft from prompt (does NOT activate yet)
    res = client.post(
        '/api/v1/admin/policies/prompt-draft',
        headers=admin_headers,
        json={'prompt': 'Change female security escort cutoff from 8 PM to 9:30 PM.'},
    )
    assert res.status_code == 201
    draft = res.json()
    assert draft['company_id'] == 'COMPANY_A'
    assert draft['status'] == 'DRAFT'
    assert draft['action'] == 'update'
    assert draft['section_number'] == '8'
    assert draft['filename'].startswith('COMPANY_A_v')
    assert draft['filename'].endswith('.txt')
    assert '9:30 PM' in draft['updated_section_text']

    # Active version must remain unchanged while in preview/DRAFT state
    assert app.state.db.active('COMPANY_A') == old_version

    # File exists on disk inside generated_policies/COMPANY_A
    expected_file = cfg.data_dir / 'generated_policies' / 'COMPANY_A' / draft['filename']
    assert expected_file.exists()

    # 2. Download generated file and verify targeted section patching preserved untouched sections
    dl = client.get(draft['download_url'], headers=admin_headers)
    assert dl.status_code == 200
    file_text = dl.text
    assert '9:30 PM' in file_text
    assert '14. Cost restrictions' in file_text
    assert 'INR 1200' in file_text

    # 3. Confirm & Activate the generated policy
    act = client.post(f"/api/v1/admin/policies/prompt-draft/{draft['draft_id']}/activate", headers=admin_headers)
    assert act.status_code == 201
    new_version = act.json()['id']
    assert act.json()['status'] == 'ACTIVE'
    assert new_version != old_version
    assert app.state.db.active('COMPANY_A') == new_version

    # Re-activating the same draft returns 409 Conflict
    assert client.post(f"/api/v1/admin/policies/prompt-draft/{draft['draft_id']}/activate", headers=admin_headers).status_code == 409

    # Evidence for Section 8 in active version now contains the prompt update
    evidence, _ = app.state.retriever.retrieve('COMPANY_A', new_version, 'security escort')
    assert any('9:30 PM' in c.text for c in evidence)

    # Employee chat now reflects the newly activated version
    chat_res = client.post('/api/v1/chat', headers=emp_headers, json={'question': 'When is a security escort mandatory?'})
    assert chat_res.status_code == 200
    assert chat_res.json()['policy_version'] == new_version


def test_cross_tenant_draft_isolation_and_query_override_rejected(system, cfg):
    app, client = system
    admin_a = headers(cfg, company='COMPANY_A', role='policy_admin')
    admin_b = headers(cfg, company='COMPANY_B', role='policy_admin')
    company_b_before = app.state.db.active('COMPANY_B')

    # Query param tenant override rejected with 422
    r = client.post(
        '/api/v1/admin/policies/prompt-draft?company_id=COMPANY_B',
        headers=admin_a,
        json={'prompt': 'Change cost limit to INR 2000'},
    )
    assert r.status_code == 422

    # Company A creates a draft; Company B admin cannot download or activate it -> 404
    draft = client.post('/api/v1/admin/policies/prompt-draft', headers=admin_a, json={'prompt': 'Update escort timing to 9 PM'}).json()
    assert client.get(draft['download_url'], headers=admin_b).status_code == 404
    assert client.post(f"/api/v1/admin/policies/prompt-draft/{draft['draft_id']}/activate", headers=admin_b).status_code == 404

    # Activating Company A's draft does not affect Company B
    assert client.post(f"/api/v1/admin/policies/prompt-draft/{draft['draft_id']}/activate", headers=admin_a).status_code == 201
    assert app.state.db.active('COMPANY_B') == company_b_before


def test_prompt_can_add_new_section_to_policy(system, cfg):
    app, client = system
    admin_a = headers(cfg, company='COMPANY_A', role='policy_admin')

    res = client.post(
        '/api/v1/admin/policies/prompt-draft',
        headers=admin_a,
        json={'prompt': 'Add a new section: employees using electric vehicles receive free EV charging bays at the office.'},
    )
    assert res.status_code == 201
    draft = res.json()
    assert draft['action'] == 'add'
    assert draft['section_number'] == '21'

    act = client.post(f"/api/v1/admin/policies/prompt-draft/{draft['draft_id']}/activate", headers=admin_a)
    assert act.status_code == 201
    new_version = act.json()['id']
    chunks = app.state.db.chunks('COMPANY_A', new_version)
    assert any(c.section_number == '21' and 'EV charging' in c.text for c in chunks)


def test_hosted_llm_generate_policy_patch_transport(cfg):
    captured = {}

    async def exercise():
        provider = HostedLLM(cfg)
        await provider.client.aclose()

        def handler(request):
            captured['body'] = json.loads(request.content)
            return httpx.Response(200, json={
                'choices': [{
                    'message': {
                        'content': json.dumps({
                            'action': 'update',
                            'section_number': '14',
                            'section_title': 'Cost restrictions',
                            'updated_section_body': 'The maximum approved cab cost is INR 1500 per trip.\n\nOperational procedure: Desk obtains estimate first.',
                            'summary': 'Raised maximum cab cost from INR 1200 to INR 1500.',
                        })
                    }
                }]
            })

        provider.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider.settings.llm_base_url = 'https://example.invalid/v1'
        raw = await provider.generate_policy_patch(
            company_name='Apex Technologies',
            prompt='Increase max cab fare to INR 1500',
            section_catalog=[{'section_number': '14', 'section_title': 'Cost restrictions'}],
            candidate_sections=[{'section_number': '14', 'section_title': 'Cost restrictions', 'body': 'Max is INR 1200.'}],
            next_section_number=21,
        )
        parsed = json.loads(raw)
        assert parsed['section_number'] == '14'
        assert 'INR 1500' in parsed['updated_section_body']
        assert Path(cfg.data_dir).exists()
        await provider.close()

    asyncio.run(exercise())
    assert captured['body']['response_format'] == {'type': 'json_object'}
