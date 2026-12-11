# Generated manually for V4 auction plate queue + operator token

import uuid

from django.db import migrations, models
import django.db.models.deletion


def populate_operator_tokens(apps, schema_editor):
	LiveBroadcastSession = apps.get_model("plates", "LiveBroadcastSession")
	for session in LiveBroadcastSession.objects.all().iterator():
		if not session.operator_token:
			session.operator_token = uuid.uuid4()
			session.save(update_fields=["operator_token"])


class Migration(migrations.Migration):

	dependencies = [
		("plates", "0013_livebroadcastsession_new_style_display_token"),
	]

	operations = [
		migrations.CreateModel(
			name="LiveAuctionQueueEntry",
			fields=[
				("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
				("created_at", models.DateTimeField(auto_now_add=True)),
				("updated_at", models.DateTimeField(auto_now=True)),
				("plate_type", models.CharField(choices=[
					("abudhabi", "Abu Dhabi"),
					("dubai", "Dubai"),
					("dubai_yellow", "Dubai Yellow"),
					("sharjah", "Sharjah"),
					("ajman", "Ajman"),
					("rasalkhimma", "Ras Al Khaimah"),
					("ummalquain", "Umm Al Quwain"),
					("fujairah", "Fujairah"),
					("du", "du"),
					("etisalat", "Etisalat"),
				], max_length=20)),
				("code", models.CharField(blank=True, default="", max_length=10)),
				("number", models.CharField(blank=True, default="", max_length=10)),
				("phone_number", models.CharField(blank=True, default="", max_length=30)),
				("sort_order", models.PositiveIntegerField(db_index=True, default=0)),
				("is_sold", models.BooleanField(db_index=True, default=False)),
				("sold_at", models.DateTimeField(blank=True, null=True)),
				("session", models.ForeignKey(
					on_delete=django.db.models.deletion.CASCADE,
					related_name="queue_entries",
					to="plates.livebroadcastsession",
				)),
			],
			options={
				"verbose_name": "Live Auction Queue Entry",
				"verbose_name_plural": "Live Auction Queue Entries",
				"ordering": ["sort_order", "id"],
			},
		),
		migrations.AddIndex(
			model_name="liveauctionqueueentry",
			index=models.Index(fields=["session", "sort_order"], name="plates_live_session_7a1c2d_idx"),
		),
		migrations.AddIndex(
			model_name="liveauctionqueueentry",
			index=models.Index(fields=["session", "is_sold"], name="plates_live_session_8b2e3f_idx"),
		),
		migrations.AddField(
			model_name="livebroadcastsession",
			name="operator_token",
			field=models.UUIDField(default=uuid.uuid4, editable=False, null=True),
		),
		migrations.RunPython(populate_operator_tokens, migrations.RunPython.noop),
		migrations.AlterField(
			model_name="livebroadcastsession",
			name="operator_token",
			field=models.UUIDField(default=uuid.uuid4, editable=False, unique=True),
		),
		migrations.AddField(
			model_name="livebroadcastsession",
			name="active_queue_entry",
			field=models.ForeignKey(
				blank=True,
				null=True,
				on_delete=django.db.models.deletion.SET_NULL,
				related_name="+",
				to="plates.liveauctionqueueentry",
			),
		),
	]
