CREATE TABLE "sagas_librarian_members" (
	"attribute_id" integer NOT NULL,
	"member" text COLLATE "C" NOT NULL,
	"seen_at" bigint NOT NULL,
	CONSTRAINT "sagas_librarian_members_attribute_id_member_pk" PRIMARY KEY("attribute_id","member")
);
--> statement-breakpoint
CREATE TABLE "sagas_librarian_passes" (
	"realm_id" integer PRIMARY KEY NOT NULL,
	"seq" integer NOT NULL,
	"mode" text COLLATE "C" NOT NULL,
	"started_at" bigint NOT NULL,
	"finished_at" bigint NOT NULL,
	"complete" boolean NOT NULL,
	"report" json NOT NULL,
	"error" text COLLATE "C",
	CONSTRAINT "sagas_librarian_passes_mode" CHECK ("mode" IN ('local', 'full'))
);
--> statement-breakpoint
ALTER TABLE "sagas_librarian_members" ADD CONSTRAINT "sagas_librarian_members_attribute_id_sagas_attributes_id_fk" FOREIGN KEY ("attribute_id") REFERENCES "public"."sagas_attributes"("id") ON DELETE cascade ON UPDATE no action DEFERRABLE INITIALLY IMMEDIATE;--> statement-breakpoint
ALTER TABLE "sagas_librarian_passes" ADD CONSTRAINT "sagas_librarian_passes_realm_id_sagas_realms_id_fk" FOREIGN KEY ("realm_id") REFERENCES "public"."sagas_realms"("id") ON DELETE cascade ON UPDATE no action DEFERRABLE INITIALLY IMMEDIATE;