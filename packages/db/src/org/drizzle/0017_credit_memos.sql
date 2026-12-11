-- Credit memos on one invoice (#149): the `credit_memos` table and `invoices.amount_credited`, the
-- total of its live memos. Existing invoices have none, so they get 0 and keep their status.
CREATE TABLE `credit_memos` (
	`id` text PRIMARY KEY NOT NULL,
	`invoice_id` text NOT NULL,
	`date` text NOT NULL,
	`amount` integer NOT NULL,
	`account_id` text NOT NULL,
	`reason` text,
	`entry_id` text,
	`created_by` text,
	`created_by_actor` text DEFAULT 'user' NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`voided_at` text,
	FOREIGN KEY (`invoice_id`) REFERENCES `invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`entry_id`) REFERENCES `journal_entries`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "credit_memos_amount_pos" CHECK("credit_memos"."amount" > 0)
);
--> statement-breakpoint
CREATE INDEX `credit_memos_invoice_idx` ON `credit_memos` (`invoice_id`);--> statement-breakpoint
ALTER TABLE `invoices` ADD `amount_credited` integer DEFAULT 0 NOT NULL;