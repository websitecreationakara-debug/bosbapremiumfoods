import { Progress } from "@/components/ui/progress";

// Shared by the basket drawer and the checkout add-on popup, so both word and
// draw the free-delivery target the same way.
export function FreeDeliveryProgress({
  subtotal,
  threshold,
}: {
  subtotal: number;
  threshold: number;
}) {
  const progress = Math.min((subtotal / threshold) * 100, 100);
  const remaining = Math.max(threshold - subtotal, 0);

  return (
    <div className="space-y-2">
      <p className="text-xs font-medium">
        {remaining > 0 ? (
          <>
            Spend <span className="font-bold text-brand">${remaining.toFixed(2)}</span> more for
            free delivery
          </>
        ) : (
          <span className="text-brand font-bold">🎉 You qualify for free delivery!</span>
        )}
      </p>
      <Progress value={progress} className="h-1.5" />
    </div>
  );
}
