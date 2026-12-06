import { useState } from 'react';
import {
  BarChart, Bar, AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer,
} from 'recharts';
import { Linkedin, Twitter, Instagram, TrendingUp, MessageSquare, Repeat2, Clock } from 'lucide-react';
import { format, parseISO, subDays, eachDayOfInterval, startOfDay } from 'date-fns';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { PostCard } from './PostCard';
import type { TrackedProfile, SocialPost, ProfileStats, SocialPlatform } from '@/types/socialListener';

const PLATFORM_ICONS: Record<SocialPlatform, React.ElementType> = {
  linkedin: Linkedin,
  twitter: Twitter,
  instagram: Instagram,
};

const PLATFORM_COLORS: Record<SocialPlatform, string> = {
  linkedin: 'hsl(var(--chart-1))',
  twitter: 'hsl(var(--chart-5))',
  instagram: 'hsl(var(--chart-6))',
};

interface MicroViewProps {
  profiles: TrackedProfile[];
  profileStatsList: ProfileStats[];
  getPostsForProfile: (id: string) => SocialPost[];
}

function buildProfileTimeline(posts: SocialPost[]) {
  const days = eachDayOfInterval({ start: subDays(new Date(), 29), end: new Date() });
  return days.map((day) => {
    const key = format(day, 'MMM d');
    const dayPosts = posts.filter(
      (p) =>
        format(startOfDay(parseISO(p.postedAt)), 'MMM d') === key,
    );
    return {
      date: key,
      posts: dayPosts.length,
      reactions: dayPosts.reduce((s, p) => s + p.totalReactions, 0),
    };
  });
}

function ProfileCard({
  profile,
  stats,
  selected,
  onClick,
}: {
  profile: TrackedProfile;
  stats: ProfileStats;
  selected: boolean;
  onClick: () => void;
}) {
  const Icon = PLATFORM_ICONS[profile.platform];
  return (
    <button
      onClick={onClick}
      className={`w-full text-left p-3 rounded-lg border transition-all cursor-pointer ${
        selected
          ? 'border-ink bg-secondary '
          : 'border-border bg-card hover:border-border '
      }`}
    >
      <div className="flex items-center gap-2 mb-2">
        <Icon className="w-4 h-4 shrink-0" style={{ color: PLATFORM_COLORS[profile.platform] }} />
        <span className="text-xs font-semibold text-foreground truncate">
          {stats.displayName}
        </span>
        {selected && (
          <Badge className="ml-auto text-[11px] h-5 px-1.5">Selected</Badge>
        )}
      </div>
      <div className="grid grid-cols-3 gap-1">
        {[
          { label: 'Posts', value: stats.postCount },
          { label: 'Reactions', value: stats.totalReactions },
          { label: 'Avg Eng.', value: stats.avgEngagement },
        ].map(({ label, value }) => (
          <div key={label} className="text-center">
            <p className="text-[11px] text-muted-foreground ">{label}</p>
            <p className="text-xs font-semibold text-text-2 tabular-nums">{value}</p>
          </div>
        ))}
      </div>
    </button>
  );
}

export function MicroView({ profiles, profileStatsList, getPostsForProfile }: MicroViewProps) {
  const [selectedId, setSelectedId] = useState<string>(profiles[0]?.id ?? '');

  const selectedProfile = profiles.find((p) => p.id === selectedId);
  const selectedStats = profileStatsList.find((s) => s.profileId === selectedId);
  const selectedPosts = selectedId ? getPostsForProfile(selectedId) : [];
  const timeline = buildProfileTimeline(selectedPosts);

  if (profiles.length === 0) {
    return (
      <Card className="border-border ">
        <CardContent className="py-16 text-center">
          <p className="text-sm text-muted-foreground ">
            Add profiles to see per-profile analytics.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      {/* Profile selector */}
      <div className="lg:col-span-1 space-y-2">
        <p className="text-xs font-medium text-muted-foreground px-1">
          Profiles
        </p>
        <div className="space-y-2">
          {profiles.map((p) => {
            const stats = profileStatsList.find((s) => s.profileId === p.id)!;
            if (!stats) return null;
            return (
              <ProfileCard
                key={p.id}
                profile={p}
                stats={stats}
                selected={p.id === selectedId}
                onClick={() => setSelectedId(p.id)}
              />
            );
          })}
        </div>
      </div>

      {/* Profile detail */}
      <div className="lg:col-span-2 space-y-4">
        {selectedProfile && selectedStats ? (
          <>
            {/* Header */}
            <div className="flex items-center gap-3 p-4 rounded-lg border border-border bg-card ">
              {(() => {
                const Icon = PLATFORM_ICONS[selectedProfile.platform];
                return <Icon className="w-5 h-5 shrink-0" style={{ color: PLATFORM_COLORS[selectedProfile.platform] }} />;
              })()}
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-foreground ">
                  {selectedStats.displayName}
                </p>
                <a
                  href={selectedProfile.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-primary hover:underline truncate block"
                >
                  {selectedProfile.url}
                </a>
              </div>
              <div className="grid grid-cols-2 gap-3 text-center">
                {[
                  { icon: TrendingUp, label: 'Posts/wk', value: selectedStats.postsPerWeek },
                  { icon: Clock, label: 'Total Posts', value: selectedStats.postCount },
                  { icon: TrendingUp, label: 'Reactions', value: selectedStats.totalReactions.toLocaleString() },
                  { icon: MessageSquare, label: 'Comments', value: selectedStats.totalComments.toLocaleString() },
                ].map(({ icon: Icon, label, value }) => (
                  <div key={label}>
                    <p className="text-[11px] text-muted-foreground ">{label}</p>
                    <p className="text-sm font-semibold text-foreground tabular-nums">{value}</p>
                  </div>
                ))}
              </div>
            </div>

            {/* Timeline chart */}
            <Card className="border-border ">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold text-text-2 ">
                  Activity — Last 30 Days
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ResponsiveContainer width="100%" height={160}>
                  <AreaChart data={timeline}>
                    <defs>
                      <linearGradient id="gradProfile" x1="0" y1="0" x2="0" y2="1">
                        <stop
                          offset="5%"
                          stopColor={PLATFORM_COLORS[selectedProfile.platform]}
                          stopOpacity={0.25}
                        />
                        <stop
                          offset="95%"
                          stopColor={PLATFORM_COLORS[selectedProfile.platform]}
                          stopOpacity={0}
                        />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" strokeOpacity={0.5} />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 10, fill: 'hsl(var(--muted-foreground))' }}
                      tickLine={false}
                      axisLine={false}
                      interval={6}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 10, fill: 'hsl(var(--muted-foreground))' }}
                      tickLine={false}
                      axisLine={false}
                      width={25}
                    />
                    <Tooltip contentStyle={{ fontSize: 11, borderRadius: 6 }} />
                    <Area
                      type="monotone"
                      dataKey="posts"
                      name="Posts"
                      stroke={PLATFORM_COLORS[selectedProfile.platform]}
                      fill="url(#gradProfile)"
                      strokeWidth={2}
                      dot={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>

            {/* Engagement per post bar chart */}
            {selectedPosts.length > 0 && (
              <Card className="border-border ">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-semibold text-text-2 ">
                    Post Engagement (last {Math.min(selectedPosts.length, 15)} posts)
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ResponsiveContainer width="100%" height={160}>
                    <BarChart
                      data={selectedPosts.slice(0, 15).map((p, i) => ({
                        post: `Post ${i + 1}`,
                        reactions: p.totalReactions,
                        comments: p.comments,
                        reposts: p.reposts,
                      }))}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" strokeOpacity={0.4} />
                      <XAxis
                        dataKey="post"
                        tick={{ fontSize: 9, fill: 'hsl(var(--muted-foreground))' }}
                        tickLine={false}
                        axisLine={false}
                      />
                      <YAxis
                        tick={{ fontSize: 10, fill: 'hsl(var(--muted-foreground))' }}
                        tickLine={false}
                        axisLine={false}
                        width={30}
                      />
                      <Tooltip contentStyle={{ fontSize: 11, borderRadius: 6 }} />
                      <Bar dataKey="reactions" name="Reactions" fill="hsl(var(--chart-1))" radius={[2, 2, 0, 0]} />
                      <Bar dataKey="comments" name="Comments" fill="hsl(var(--chart-3))" radius={[2, 2, 0, 0]} />
                      <Bar dataKey="reposts" name="Reposts" fill="hsl(var(--chart-2))" radius={[2, 2, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>
            )}

            {/* Posts feed */}
            <Card className="border-border ">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold text-text-2 flex items-center gap-2">
                  <Repeat2 className="w-4 h-4 text-primary" />
                  Posts Feed
                  <Badge variant="secondary" className="ml-auto text-xs">
                    {selectedPosts.length}
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {selectedPosts.length === 0 ? (
                  <p className="text-xs text-muted-foreground py-4 text-center">
                    No posts scraped for this profile yet.
                  </p>
                ) : (
                  <ScrollArea className="h-[480px] pr-2">
                    <div className="space-y-2">
                      {selectedPosts.map((post) => (
                        <PostCard key={post.id} post={post} compact />
                      ))}
                    </div>
                  </ScrollArea>
                )}
              </CardContent>
            </Card>
          </>
        ) : (
          <div className="flex items-center justify-center h-48 text-sm text-muted-foreground">
            Select a profile to view details
          </div>
        )}
      </div>
    </div>
  );
}
