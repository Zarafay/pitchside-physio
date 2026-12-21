"""Reproducible source inventory, not runtime or production-delivery certification."""
import json
from datetime import datetime, timezone
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
catalog = json.loads((ROOT / 'output/planning/notification-event-catalog.v2.json').read_text())
scopes = {
    'api': ('apps/api/src', {'.ts'}),
    'database': ('supabase/migrations', {'.sql'}),
    'tests': ('tests', {'.ts'}),
}
files = {name: [(p.relative_to(ROOT).as_posix(), p.read_text().splitlines())
                for p in (ROOT / folder).rglob('*') if p.suffix in suffixes]
         for name, (folder, suffixes) in scopes.items()}
# Provider-owned flows need Auth configuration/captured-email evidence instead
# of an application emit call. Dynamic names still require manual tracing.
provider_owned = {'auth.verification_requested', 'auth.password_reset_requested', 'auth.email_change_requested'}
rows = []
for event in catalog['events']:
    name = event['event_type']
    refs = {scope: [{'file': path, 'lines': [i for i, line in enumerate(lines, 1) if name in line]}
                    for path, lines in entries if any(name in line for line in lines)]
            for scope, entries in files.items()}
    rows.append({
        'event_type': name,
        'catalog_annotation': event['status'],
        'catalog_evidence': event.get('implementation_evidence'),
        'literal_references': refs,
        'review_state': 'provider_owned_flow' if name in provider_owned else
                        'source_references_require_semantic_verification' if refs['api'] or refs['database'] else
                        'no_literal_producer_evidence_dynamic_or_missing_review_required',
    })
result = {
    'generated_at': datetime.now(timezone.utc).isoformat(),
    'scope': 'Literal source references only. A reference may be a guard, test, SQL migration or producer. Presence does not prove execution, complete recipients, client UX or provider delivery; absence may be a dynamic name. Do not count these as implemented events.',
    'catalog_events': len(rows),
    'with_api_or_database_literal_reference': sum(bool(r['literal_references']['api'] or r['literal_references']['database']) for r in rows),
    'with_test_literal_reference': sum(bool(r['literal_references']['tests']) for r in rows),
    'provider_owned_flows': sorted(provider_owned),
    'known_dynamic_patterns_to_trace': [
        {'file': 'apps/api/src/domain.ts', 'pattern': 'message.${c.kind}_released', 'note': 'Trace validated conversation kind, audience and moderation before claiming coverage.'},
        {'file': 'apps/api/src/routes-jobs.ts', 'pattern': 'application.${status}', 'note': 'Trace the allowed statuses and audience in this route; dynamic source presence is not runtime coverage.'},
    ],
    'events': rows,
}
path = ROOT / 'output/implementation/notification-source-inventory.json'
path.parent.mkdir(parents=True, exist_ok=True)
path.write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps({k: result[k] for k in ['catalog_events','with_api_or_database_literal_reference','with_test_literal_reference']}))
