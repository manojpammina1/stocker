"use client";

import { useEffect, useState } from "react";
import { MessageSquare, ThumbsDown, ThumbsUp, Eye } from "lucide-react";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import type { Profile, TickerComment, TickerVote } from "@/lib/types";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

interface TickerCollaborationProps {
  symbol: string;
  profile: Profile;
  initialVotes: TickerVote[];
  initialComments: TickerComment[];
  previewMode: boolean;
}

export function TickerCollaboration({
  symbol,
  profile,
  initialVotes,
  initialComments,
  previewMode,
}: TickerCollaborationProps) {
  const [votes, setVotes] = useState<TickerVote[]>(initialVotes);
  const [comments, setComments] = useState<TickerComment[]>(initialComments);
  const [stance, setStance] = useState<"bull" | "bear" | "question">("bull");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (previewMode) return;
    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;

    const channel = supabase
      .channel(`collab-${symbol}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ticker_votes", filter: `symbol=eq.${symbol}` },
        async () => {
          const { data } = await supabase
            .from("ticker_votes")
            .select("*")
            .eq("symbol", symbol);
          if (data) setVotes(data as TickerVote[]);
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ticker_comments", filter: `symbol=eq.${symbol}` },
        async () => {
          const { data } = await supabase
            .from("ticker_comments")
            .select("*, profiles(display_name, email)")
            .eq("symbol", symbol)
            .order("created_at", { ascending: false });
          if (data) setComments(data as TickerComment[]);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [symbol, previewMode]);

  const myVote = votes.find((v) => v.user_id === profile.id)?.vote;
  const counts = {
    add: votes.filter((v) => v.vote === "add").length,
    watch: votes.filter((v) => v.vote === "watch").length,
    pass: votes.filter((v) => v.vote === "pass").length,
  };

  async function castVote(vote: "add" | "watch" | "pass") {
    if (previewMode) {
      setVotes((prev) => [
        ...prev.filter((v) => v.user_id !== profile.id),
        { symbol, user_id: profile.id, vote },
      ]);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (!supabase) return;
    await supabase
      .from("ticker_votes")
      .upsert({ symbol, user_id: profile.id, vote, updated_at: new Date().toISOString() });
  }

  async function submitComment(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = body.trim();
    if (!trimmed) return;
    setSaving(true);

    if (previewMode) {
      setComments((prev) => [
        {
          id: `local-${Date.now()}`,
          symbol,
          user_id: profile.id,
          stance,
          body: trimmed,
          created_at: new Date().toISOString(),
          profiles: { display_name: profile.display_name, email: profile.email },
        },
        ...prev,
      ]);
      setBody("");
      setSaving(false);
      return;
    }

    const supabase = createBrowserSupabaseClient();
    if (supabase) {
      await supabase.from("ticker_comments").insert({
        symbol,
        user_id: profile.id,
        stance,
        body: trimmed,
      });
      setBody("");
    }
    setSaving(false);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <Card>
        <CardHeader>
          <CardTitle>Friend Conviction Vote</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <Button
              variant={myVote === "add" ? "default" : "secondary"}
              size="sm"
              onClick={() => castVote("add")}
            >
              <ThumbsUp className="h-3.5 w-3.5" /> Add ({counts.add})
            </Button>
            <Button
              variant={myVote === "watch" ? "default" : "secondary"}
              size="sm"
              onClick={() => castVote("watch")}
            >
              <Eye className="h-3.5 w-3.5" /> Watch ({counts.watch})
            </Button>
            <Button
              variant={myVote === "pass" ? "destructive" : "secondary"}
              size="sm"
              onClick={() => castVote("pass")}
            >
              <ThumbsDown className="h-3.5 w-3.5" /> Pass ({counts.pass})
            </Button>
          </div>
          <p className="text-xs text-slate-400">
            Votes sync in real time across invited friends so you can compare research conviction.
          </p>
        </CardContent>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4 text-emerald-400" />
            Bull / Bear / Question Notes
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <form onSubmit={submitComment} className="space-y-2">
            <div className="flex flex-wrap gap-2">
              {(["bull", "bear", "question"] as const).map((s) => (
                <Button
                  key={s}
                  type="button"
                  size="sm"
                  variant={stance === s ? "default" : "outline"}
                  onClick={() => setStance(s)}
                >
                  {s === "bull" ? "Bull Case" : s === "bear" ? "Bear Case" : "Question"}
                </Button>
              ))}
            </div>
            <div className="flex gap-2">
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={2}
                placeholder={`Share a ${stance} note on ${symbol}...`}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-emerald-400"
              />
              <Button type="submit" disabled={saving || !body.trim()}>
                Post
              </Button>
            </div>
          </form>

          <div className="space-y-2.5">
            {comments.length === 0 ? (
              <p className="text-xs text-slate-500">No notes yet. Start the discussion above.</p>
            ) : (
              comments.map((c) => (
                <div
                  key={c.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-sm"
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={
                          c.stance === "bull"
                            ? "success"
                            : c.stance === "bear"
                            ? "danger"
                            : "warning"
                        }
                      >
                        {c.stance}
                      </Badge>
                      <span className="text-xs font-medium text-slate-300">
                        {c.profiles?.display_name || c.profiles?.email || "Member"}
                      </span>
                    </div>
                    <span className="text-xs text-slate-500">
                      {new Date(c.created_at).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="text-slate-200">{c.body}</p>
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
