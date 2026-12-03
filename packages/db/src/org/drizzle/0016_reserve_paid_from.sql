-- Reserves paid from personal accounts (#142): `reserves.paid_from` and the set-asides draws record.
-- Migrations run in a transaction with foreign keys on, and reserve_parts references reserves, so
-- the column is added in place (with its check as a column constraint) instead of rebuilding the
-- table the way drizzle-kit generates it. Existing reserves get 'business', today's behavior.
CREATE TABLE `reserve_set_asides` (
	`id` text PRIMARY KEY NOT NULL,
	`part_id` text NOT NULL,
	`tax_year` integer NOT NULL,
	`date` text NOT NULL,
	`amount` integer NOT NULL,
	`entry_id` text,
	`note` text,
	`created_by` text,
	`created_by_actor` text DEFAULT 'user' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`part_id`) REFERENCES `reserve_parts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reserve_set_asides_amount_pos" CHECK("reserve_set_asides"."amount" > 0)
);
--> statement-breakpoint
CREATE INDEX `reserve_set_asides_part_idx` ON `reserve_set_asides` (`part_id`,`tax_year`);--> statement-breakpoint
CREATE INDEX `reserve_set_asides_entry_idx` ON `reserve_set_asides` (`entry_id`);--> statement-breakpoint
ALTER TABLE `reserves` ADD `paid_from` text DEFAULT 'business' NOT NULL CONSTRAINT "reserves_paid_from_ck" CHECK("paid_from" in ('business','personal'));