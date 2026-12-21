import { localDemoPassword, localDemoAdminEmail } from "./lib/local-demo.ts";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { authAdmin } from "../apps/api/src/auth.ts";
import { emit } from "../apps/api/src/events.ts";
import { createThread, releaseMessage } from "../apps/api/src/domain.ts";
const password = localDemoPassword();
// Never create a second admin when reopening an older local database.
const existingAdmin = await one(
  pool,
  "select 1 from public.profiles where is_admin limit 1",
);
if (
  existingAdmin &&
  !(await one(pool, "select 1 from public.profiles where is_admin and email=$1", [
    localDemoAdminEmail,
  ]))
)
  throw new Error(
    "Set LOCAL_DEMO_ADMIN_EMAIL to the existing local administrator address in .env.demo.local.",
  );
const people = [
  [
    localDemoAdminEmail,
    "Pitchside Admin",
    "Club organiser",
    false,
    true,
  ],
  ["club@example.test", "Aoife Murphy", "Club organiser", false, false],
  ["physio@example.test", "Sarah O’Brien", "Physiotherapist", true, false],
  ["therapist@example.test", "Conor Walsh", "Physiotherapist", true, false],
  ["new@example.test", "Jamie Kelly", "Physiotherapist", true, false],
] as const;
const users: Record<string, string> = {};
for (const [email, name, profession, practitioner, isAdmin] of people) {
  let p = await one(pool, "select id from public.profiles where email=$1", [
    email,
  ]);
  if (!p) {
    const { data, error } = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error) throw error;
    const id = data.user.id;
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession,is_practitioner,is_admin,verification_status,county,experience_years,bio) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [
        id,
        email,
        name,
        profession,
        practitioner,
        isAdmin,
        email === "new@example.test" ? "pending" : "verified",
        "Dublin",
        practitioner ? 7 : 0,
        practitioner
          ? "Synthetic demo profile. Experienced in pitchside care and sports rehabilitation."
          : "Synthetic club organiser for local testing.",
      ],
    );
    p = { id };
    if (practitioner)
      for (const [kind, label] of [
        ["qualification", "BSc Physiotherapy"],
        ["insurance", "Professional indemnity insurance"],
        ["first_aid", "Pitchside first aid"],
      ])
        await pool.query(
          "insert into public.credentials(user_id,kind,label,expires_at,status,review_note) values($1,$2,$3,$4,$5,$6)",
          [
            id,
            kind,
            label,
            "2028-12-31",
            email === "new@example.test" ? "pending" : "approved",
            "Synthetic demo credential — no real document.",
          ],
        );
  }
  users[email] = p.id;
}
const bucket = await authAdmin.storage.getBucket("credentials");
if (bucket.error) {
  const { error } = await authAdmin.storage.createBucket("credentials", {
    public: false,
    fileSizeLimit: 10485760,
    allowedMimeTypes: ["application/pdf", "image/jpeg", "image/png"],
  });
  if (error) throw error;
}
await transaction(async (db) => {
  if (await one(db, "select 1 from public.jobs limit 1")) return;
  const org = await one(
    db,
    "insert into public.organisations(name,county) values('Clontarf Sports Club','Dublin') returning id",
  );
  const owner = users["club@example.test"];
  await db.query("insert into public.memberships values($1,$2,'owner')", [
    org.id,
    owner,
  ]);
  const jobs = [
    [
      "Senior rugby · Saturday match day",
      "Rugby",
      "Dublin",
      "Clontarf RFC, Castle Avenue",
      18000,
      "fixture",
      3,
    ],
    [
      "Ladies football · league fixture",
      "Gaelic football",
      "Kildare",
      "Naas GAA, Sallins Road",
      15000,
      "fixture",
      5,
    ],
    [
      "First-team physio · 2027 season",
      "Soccer",
      "Dublin",
      "North Dublin training ground",
      null,
      "seasonal",
      40,
    ],
    [
      "Camogie championship cover",
      "Camogie",
      "Wicklow",
      "Bray Emmets GAA",
      16000,
      "fixture",
      9,
    ],
    [
      "U21 hurling · weekend cover",
      "Hurling",
      "Meath",
      "Trim GAA grounds",
      14000,
      "fixture",
      11,
    ],
    [
      "Club physiotherapist · annual role",
      "Rugby",
      "Cork",
      "Cork club training centre",
      null,
      "yearly",
      45,
    ],
  ];
  for (let i = 0; i < jobs.length; i++) {
    const [title, sport, county, venue, budget, type, days] = jobs[i];
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + Number(days));
    start.setUTCHours(14, 0, 0, 0);
    const end = new Date(start.getTime() + 3 * 3600000),
      arrival = new Date(start.getTime() - 30 * 60000);
    const j = await one(
      db,
      `insert into public.jobs(owner_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,cover_type,budget,payer_id,description,duties,contact_name,contact_phone,commitment,application_deadline) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$1,$12,$13,'Aoife Murphy','Demo contact only',$14,$15) returning *`,
      [
        owner,
        org.id,
        title,
        sport,
        county,
        venue,
        start,
        end,
        arrival,
        type,
        budget,
        "Support our players with professional pitchside cover. We are looking for a qualified practitioner to provide pre-match preparation, pitchside assessment and post-match advice. All listings in this local workspace are synthetic.",
        ["Pitchside first aid", "Pre-match strapping", "Post-match assessment"],
        type === "fixture"
          ? "Single fixture"
          : "Two training evenings and match days",
        new Date(Date.now() + 30 * 86400000),
      ],
    );
    await emit(
      db,
      type === "fixture" ? "job.published" : "advert.published",
      "job",
      j.id,
      owner,
      [owner],
    );
    if (i < 2) {
      for (const [n, email] of [
        "physio@example.test",
        "therapist@example.test",
      ].entries())
        await db.query(
          "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,$3,$4,1)",
          [
            j.id,
            users[email],
            Number(budget) + n * 2000,
            `Practitioner ${String.fromCharCode(65 + n)}`,
          ],
        );
      const cid = await createThread(
        db,
        j,
        users["physio@example.test"],
        "fixture",
      );
      const m = await one(
        db,
        "insert into public.messages(conversation_id,author_id,client_message_id,body) values($1,$2,gen_random_uuid(),'Is equipment available at the venue?') returning *",
        [cid, users["physio@example.test"]],
      );
      await releaseMessage(db, m, users["physio@example.test"]);
    }
    if (i === 2)
      await db.query(
        "insert into public.applications(job_id,practitioner_id,rates,availability,message) values($1,$2,'€55 per hour','Tuesday and Thursday evenings, weekend fixtures','I would like to discuss this seasonal role.')",
        [j.id, users["physio@example.test"]],
      );
  }
});
console.log(
  "Synthetic local accounts, credentials, opportunities and conversations ready.",
);
await pool.end();
