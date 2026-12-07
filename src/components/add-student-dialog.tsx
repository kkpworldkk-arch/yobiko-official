"use client";

import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Student } from "@/lib/types";

export function AddStudentDialog({
  onAdded,
}: {
  onAdded: (student: Student) => void;
}) {
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdLogin, setCreatedLogin] = useState<{ name: string; email: string; password: string } | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // await のあとは event.currentTarget が null になるので、先に取っておく
    const form = event.currentTarget;
    setIsSubmitting(true);
    setError(null);

    const formData = new FormData(form);
    const payload = {
      name: String(formData.get("name") ?? "").trim(),
      grade: String(formData.get("grade") ?? "").trim(),
      targetUniversity: String(formData.get("targetUniversity") ?? "").trim(),
      email: String(formData.get("email") ?? "").trim(),
    };

    try {
      const res = await fetch("/api/students", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const failure = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(failure?.error ?? "failed");
      }

      const data: { student: Student; login?: { email: string; password: string } } = await res.json();
      onAdded(data.student);
      form.reset();
      if (data.login) {
        // パスワードはこの画面でしか見られないので、閉じずに表示する
        setCreatedLogin({ name: data.student.name, ...data.login });
      } else {
        setOpen(false);
      }
    } catch (e) {
      setError(
        e instanceof Error && e.message !== "failed"
          ? e.message
          : "生徒の追加に失敗しました。入力内容を確認してください。",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setCreatedLogin(null);
      }}
    >
      <DialogTrigger className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-gold-500/30 bg-gold-500/[0.08] px-3 text-body-sm font-medium text-gold-400 transition-colors duration-300 hover:bg-gold-500/[0.14]">
        <Plus className="size-4" strokeWidth={2} />
        生徒を追加
      </DialogTrigger>
      <DialogContent>
        {createdLogin ? (
          <div className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{createdLogin.name}さんを追加しました</DialogTitle>
              <DialogDescription>
                ログイン情報は<strong>この画面でしか確認できません</strong>。控えてから閉じてください。
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-navy-800/60 p-4 text-body-sm">
              <p className="break-all">
                <span className="text-slate-500">メールアドレス: </span>
                <span className="select-all font-medium text-ivory-100">{createdLogin.email}</span>
              </p>
              <p className="break-all">
                <span className="text-slate-500">パスワード: </span>
                <span className="select-all font-mono font-medium text-ivory-100">{createdLogin.password}</span>
              </p>
            </div>
            <DialogFooter>
              <Button type="button" onClick={() => setOpen(false)} className="bg-gold-500 text-white hover:bg-gold-400">
                控えたので閉じる
              </Button>
            </DialogFooter>
          </div>
        ) : (
        <>
        <DialogHeader>
          <DialogTitle>新しい生徒を追加</DialogTitle>
          <DialogDescription>
            基本情報を登録します。メールアドレスを入れると、この生徒でログインできるアカウントも作ります。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="name">氏名</Label>
            <Input id="name" name="name" required placeholder="例: 山田 太郎" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="grade">学年</Label>
            <Input id="grade" name="grade" required placeholder="例: 高3、既卒1年" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="targetUniversity">志望大学</Label>
            <Input
              id="targetUniversity"
              name="targetUniversity"
              required
              placeholder="例: 久留米大学"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="email">ログイン用メールアドレス（任意）</Label>
            <Input id="email" name="email" type="email" placeholder="例: taro@example.com" autoComplete="off" />
            <p className="text-caption text-slate-500">入れると、パスワードを自動で決めてアカウントを作ります。</p>
          </div>
          {error && <p className="text-caption text-crimson-500">{error}</p>}

          <DialogFooter className="mt-1">
            <Button
              type="submit"
              disabled={isSubmitting}
              className="bg-gold-500 text-white hover:bg-gold-400"
            >
              {isSubmitting ? "追加しています…" : "追加する"}
            </Button>
          </DialogFooter>
        </form>
        </>
        )}
      </DialogContent>
    </Dialog>
  );
}
